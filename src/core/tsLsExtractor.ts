/**
 * Headless TypeScript surface extractor, the test transport: owns an in-process
 * language service built from the PROJECT'S OWN typescript package (walk-up
 * resolution from projectRoot, exactly like tsOracle resolves its tsc; opts.ts
 * injects a module directly; no resolvable typescript is a named rejection,
 * never a bundled fallback - version honesty).
 *
 * NOT the product path: the product reuses the user's running TS server through
 * the vscode command API (src/vscode/tsExtractor.ts). Do not wire this into the
 * extension. Lives in src/core because it imports no vscode; the purity gate
 * forbids vscode, not the compiler API (this transport only - the CHECK oracle
 * spawns its compiler; in-process is permitted here).
 */

import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";
import { fileURLToPath, pathToFileURL } from "url";
import type * as tsTypes from "typescript";
import {
  CompletionMember,
  DefinitionLocation,
  HoverSurface,
  MemberKind,
  QualifyEdit,
  ReferenceLocation,
  ReferenceQuery,
  SourceCursor,
  SurfaceExtractor,
  TypeNameHint,
  WorkspaceSymbolCandidate,
  capReferences,
  selectSoleTypeCursor,
} from "./extraction";
import { toTsCompletionMember, tsElementMemberKind } from "./tsExtraction";

type TsModule = typeof tsTypes;

// Detail resolution is one language-service call per entry; a wide receiver
// (an Express req has 105 members) must not turn one completion into hundreds
// of checker queries. Entries past the cap stay members, signature-less.
const DETAIL_RESOLVE_CAP = 32;

// The unresolved-name diagnostic codes qualifyImport keys on: TS2304 "Cannot
// find name", TS2552 "Cannot find name, did you mean". The did-you-mean
// member variants (TS2662/TS2663) are excluded: their code-fix path assumes an
// enclosing class and crashes typescript 5.9 outside one.
const UNRESOLVED_NAME_CODES = new Set([2304, 2552]);

// navto ranks fuzzily and returns everything it can match, so the by-name leg
// asks for a bounded page rather than the whole index. Wide enough that the
// exact-name hits are never crowded out by camelCase matches: the filter keeps
// only `matchKind === "exact"`, and navto orders exact matches first.
const NAVTO_MAX_RESULTS = 256;

// The ScriptElementKind strings navto reports for a declaration that can be a
// TYPE. A same-named function, variable or property is not a construction
// surface and is not a candidate.
const TS_TYPE_ELEMENT_KINDS = new Set(["class", "interface", "enum", "type"]);

/** The project's own typescript module, resolved by walking up from the
 *  project root so hoisted monorepo installs (node_modules at the repo root)
 *  resolve - the same walk tsOracle uses for its tsc. */
function resolveProjectTs(projectRoot: string): TsModule | undefined {
  let dir = path.resolve(projectRoot);
  for (;;) {
    const pkg = path.join(dir, "node_modules", "typescript");
    if (fs.existsSync(path.join(pkg, "package.json"))) {
      // createRequire anchors resolution at the package itself, so the load
      // honors the package's own main entry regardless of how THIS module was
      // bundled (esbuild rewrites bare require; an anchored one stays live).
      return createRequire(path.join(pkg, "package.json"))(pkg) as TsModule;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

/** The named start-time rejection for a tsconfig that exists but cannot be
 *  read or parsed - the same named-error pattern as the missing-typescript
 *  case (TsResolveError), so callers can tell a broken config from a broken
 *  install by name. */
function tsConfigError(ts: TsModule, configPath: string, diags: readonly tsTypes.Diagnostic[]): Error {
  const detail = diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "; ")).join("; ");
  const err = new Error(`tsconfig at ${configPath} failed to read/parse: ${detail}`);
  err.name = "TsConfigError";
  return err;
}

function positionAt(text: string, offset: number): { line: number; character: number } {
  const bounded = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < bounded; i++) {
    if (text[i] === "\n") {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: bounded - lineStart };
}

function canonicalFsPath(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function dirStatToken(dir: string): string {
  try {
    const st = fs.statSync(dir);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

export class TsLsExtractor implements SurfaceExtractor {
  private readonly service: tsTypes.LanguageService;
  // In-memory buffers over the disk state (unsaved editors). Keyed by canonical
  // fs path so symlinked URIs never duplicate program entries.
  private readonly overlays = new Map<string, { text: string; version: number }>();
  // Monotonic across close+reopen cycles so TypeScript never mistakes a
  // reopened buffer's version string for the pre-close snapshot.
  private nextOverlayVersion = 1;
  // Bumped on external invalidations (e.g. git checkout) so even non-overlaid
  // files whose mtime and size were preserved still rebuild their snapshot.
  private diskEpoch = 0;
  private disposed = false;
  // Raw config + cached file list + watched-directory stat snapshot: only
  // re-parses when explicitly invalidated or when a watched directory's stat
  // actually changed (picking up newly created/deleted files even in the same
  // tick, while doing zero tree walks across read-only queries).
  private readonly configData: unknown;
  private readonly projectRoot: string;
  private cachedFileNames: string[] = [];
  private watchedDirs = new Map<string, string>();
  private watchedTruncated = false;
  private fileNamesDirty = false;

  private constructor(
    private readonly ts: TsModule,
    projectRoot: string,
  ) {
    this.projectRoot = canonicalFsPath(projectRoot);
    const configPath = path.join(this.projectRoot, "tsconfig.json");
    // A MISSING tsconfig runs under default options (the surface's contract).
    // A tsconfig that EXISTS but cannot be read or parsed is a named
    // start-time rejection: silently answering under options the project did
    // not choose (paths, jsx, strict all lost) would make every later surface
    // differ from the project's truth.
    const configExists = ts.sys.fileExists(configPath);
    const config = configExists ? ts.readConfigFile(configPath, ts.sys.readFile) : { config: {} };
    if (config.error) {
      throw tsConfigError(ts, configPath, [config.error]);
    }
    this.configData = config.config ?? {};
    const parsed = this.parseProjectFiles();
    if (configExists) {
      // Config-level failures (circular extends, bad option values) land in
      // parsed.errors. TS18003 "no inputs were found" is a project SHAPE (an
      // overlay-only project is legitimate), not a broken config - never a
      // rejection.
      const broken = parsed.errors.filter((e) => e.code !== 18003);
      if (broken.length > 0) {
        throw tsConfigError(ts, configPath, broken);
      }
    }
    const host: tsTypes.LanguageServiceHost = {
      getScriptFileNames: () => [...new Set([...this.currentFileNames(), ...this.overlays.keys()])],
      // A disk edit to a file that was never overlaid must still rebuild the
      // program, or `c80d`'s stat-drain would apply to nothing and a file
      // rewritten in place (or reverted by `git checkout`) would answer from a
      // cached TextSource forever. The version is therefore the overlay version
      // when open, else the file's mtime+size. Dependency trees are versioned
      // constantly; they do not change mid-session, so they keep the old "1".
      getScriptVersion: (f) => {
        const file = canonicalFsPath(f);
        const overlay = this.overlays.get(file);
        if (overlay !== undefined) {
          return `o${overlay.version}`;
        }
        if (file.includes(`${path.sep}node_modules${path.sep}`)) {
          return "1";
        }
        try {
          const st = fs.statSync(file);
          return `d${this.diskEpoch}:${Math.floor(st.mtimeMs)}:${st.size}`;
        } catch {
          return "missing";
        }
      },
      getScriptSnapshot: (f) => {
        const text = this.fileText(canonicalFsPath(f));
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
      },
      getCurrentDirectory: () => this.projectRoot,
      getCompilationSettings: () => parsed.options,
      getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
      fileExists: (f) => this.overlays.has(canonicalFsPath(f)) || ts.sys.fileExists(f),
      readFile: (f) => this.fileText(canonicalFsPath(f)),
      readDirectory: ts.sys.readDirectory,
      directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories,
    };
    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  static async start(opts: { projectRoot: string; ts?: unknown }): Promise<TsLsExtractor> {
    const ts = (opts.ts as TsModule | undefined) ?? resolveProjectTs(opts.projectRoot);
    if (!ts || typeof ts.createLanguageService !== "function") {
      const err = new Error(
        `no typescript package resolvable walking up from ${opts.projectRoot} and none injected; ` +
          `refusing a bundled fallback (version honesty)`,
      );
      err.name = "TsResolveError";
      throw err;
    }
    const extractor = new TsLsExtractor(ts, path.resolve(opts.projectRoot));
    // Prime the program so the first primitive is not the one paying for the
    // full type graph. Purely the perf warm-up: a broken tsconfig never
    // reaches here - the constructor rejects it by name (TsConfigError).
    extractor.service.getProgram();
    return extractor;
  }

  openDocument(uri: string, text: string): void {
    const file = canonicalFsPath(fileURLToPath(uri));
    const version = ++this.nextOverlayVersion;
    this.overlays.set(file, { text, version });
  }

  applyEdit(uri: string, newText: string): void {
    this.openDocument(uri, newText);
  }

  /** Force non-overlaid disk snapshots to rebuild on the next query (used after
   *  git checkout or mtime-preserving writes). */
  invalidateDiskVersions(): void {
    this.diskEpoch += 1;
    this.fileNamesDirty = true;
  }

  /** Every URI currently carrying an in-memory overlay. This is the set
   *  `c80d`'s disk sync must stat: each one can diverge from disk. */
  trackedUris(): string[] {
    return [...this.overlays.keys()].map((file) => pathToFileURL(file).href);
  }

  /** Idempotent open: no-op when the file is already overlaid with identical
   *  text, applyEdit when it differs, open-from-disk when `text` is omitted. */
  ensureOpen(uri: string, text?: string): void {
    const file = canonicalFsPath(fileURLToPath(uri));
    const existing = this.overlays.get(file);
    if (existing !== undefined) {
      if (text === undefined || existing.text === text) {
        return;
      }
      this.openDocument(uri, text);
      return;
    }
    if (text === undefined) {
      try {
        text = fs.readFileSync(file, "utf8");
      } catch {
        return; // unreadable: nothing to open, and not an error for the caller
      }
    }
    this.openDocument(uri, text);
  }

  /** Drop the overlay. The file stays in the program if it still exists on
   *  disk (the project owns it); this only stops tracking unsaved text. */
  closeDocument(uri: string): void {
    this.overlays.delete(canonicalFsPath(fileURLToPath(uri)));
    this.fileNamesDirty = true;
  }

  /** Parse the tsconfig file list once and record every directory whose
   *  contents can affect `parsed.fileNames` so future `currentFileNames()`
   *  calls skip re-walking disk until a watched directory changes.
   *
   *  Recursive directory watching is scoped strictly to `parsed.wildcardDirectories`
   *  (or `cfg.include` / `readDirectory` roots when absent) and skips standard
   *  artifact/excluded trees so unrelated root dirs (`dist/`, `docs/`, `session-*`)
   *  never exhaust the budget and hide real source subdirs. If the dir cap is
   *  still exceeded, `watchedTruncated` stays true so new files are never missed. */
  private parseProjectFiles(): tsTypes.ParsedCommandLine {
    const SKIP_DIR_NAMES = new Set([
      "node_modules",
      "dist",
      "build",
      "target",
      "out",
      "coverage",
      ".venv",
      "venv",
      "bin",
      "obj",
    ]);
    const MAX_WATCHED_DIRS = 4096;
    const readDirRoots = new Set<string>();
    const nonRecursiveDirs = new Set<string>();
    const recordDir = (set: Set<string>, dir: string): void => {
      const resolved = canonicalFsPath(dir);
      if (!resolved.includes(`${path.sep}node_modules${path.sep}`)) {
        set.add(resolved);
      }
    };
    // Wrap only existing ParseConfigHost methods so minimal fakeTs stubs
    // (which omit optional sys helpers) keep working verbatim.
    const baseSys = this.ts.sys;
    const hostSys: tsTypes.ParseConfigHost = {
      ...baseSys,
      ...(typeof baseSys.readDirectory === "function"
        ? {
            readDirectory: (rootDir, extensions, excludes, includes, depth) => {
              recordDir(readDirRoots, rootDir);
              return baseSys.readDirectory(rootDir, extensions, excludes, includes, depth);
            },
          }
        : {}),
    };
    const parsed = this.ts.parseJsonConfigFileContent(this.configData, hostSys, this.projectRoot);
    this.cachedFileNames = parsed.fileNames.map((f) => canonicalFsPath(f));

    // Collect excluded directory paths declared by tsconfig `exclude`.
    const cfg = this.configData as { include?: unknown; exclude?: unknown; files?: unknown };
    const excludedDirs = new Set<string>();
    if (Array.isArray(cfg?.exclude)) {
      for (const entry of cfg.exclude) {
        if (typeof entry !== "string") {
          continue;
        }
        const head = entry.split(/[*?]/)[0].replace(/\/+$/, "");
        if (head.length > 0) {
          excludedDirs.add(canonicalFsPath(path.resolve(this.projectRoot, head)));
        }
      }
    }

    // Seed recursive roots from TypeScript's own `wildcardDirectories` when
    // present (exact set of directories whose new files can match tsconfig).
    const recursiveRoots = new Set<string>();
    const wildcards = (parsed as { wildcardDirectories?: Record<string, number> }).wildcardDirectories;
    if (wildcards !== undefined && typeof wildcards === "object") {
      for (const [dir, flags] of Object.entries(wildcards)) {
        // WatchDirectoryFlags.Recursive === 1 in TypeScript; non-recursive === 0.
        if ((flags & 1) !== 0) {
          recordDir(recursiveRoots, dir);
        } else {
          recordDir(nonRecursiveDirs, dir);
        }
      }
    } else if (Array.isArray(cfg?.include) && cfg.include.length > 0) {
      for (const entry of cfg.include) {
        if (typeof entry !== "string") {
          continue;
        }
        const head = entry.split(/[*?]/)[0].replace(/\/+$/, "");
        const candidate = head.length > 0 ? path.resolve(this.projectRoot, head) : this.projectRoot;
        try {
          if (fs.statSync(candidate).isDirectory()) {
            recordDir(recursiveRoots, candidate);
          } else {
            recordDir(nonRecursiveDirs, path.dirname(candidate));
          }
        } catch {
          recordDir(nonRecursiveDirs, path.dirname(candidate));
        }
      }
    } else if (readDirRoots.size > 0) {
      for (const d of readDirRoots) {
        recordDir(recursiveRoots, d);
      }
    } else if (!Array.isArray(cfg?.files)) {
      recordDir(recursiveRoots, this.projectRoot);
    }

    // Watch parents of missing `include` directories non-recursively so creating
    // a previously absent include root invalidates the cache without walking
    // unrelated siblings under `projectRoot`.
    if (Array.isArray(cfg?.include)) {
      for (const entry of cfg.include) {
        if (typeof entry !== "string") {
          continue;
        }
        const head = entry.split(/[*?]/)[0].replace(/\/+$/, "");
        if (head.length > 0) {
          const candidate = path.resolve(this.projectRoot, head);
          if (!fs.existsSync(candidate)) {
            recordDir(nonRecursiveDirs, path.dirname(candidate));
          }
        }
      }
    }

    // Also watch immediate parent directories of every discovered file
    // (non-recursively) so deletions/additions beside known files are detected.
    for (const file of this.cachedFileNames) {
      recordDir(nonRecursiveDirs, path.dirname(file));
    }

    const visitedDirs = new Set<string>([...nonRecursiveDirs, ...recursiveRoots]);
    const queue = [...recursiveRoots];
    const seen = new Set(queue);
    let truncated = false;
    while (queue.length > 0) {
      if (visitedDirs.size >= MAX_WATCHED_DIRS) {
        truncated = true;
        break;
      }
      const dir = queue.shift() as string;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) {
          continue;
        }
        const child = path.join(dir, entry.name);
        if (excludedDirs.has(child) || excludedDirs.has(canonicalFsPath(child))) {
          continue;
        }
        if (!seen.has(child)) {
          if (visitedDirs.size >= MAX_WATCHED_DIRS) {
            truncated = true;
            break;
          }
          seen.add(child);
          visitedDirs.add(child);
          queue.push(child);
        }
      }
      if (truncated) {
        break;
      }
    }
    const nextWatched = new Map<string, string>();
    for (const dir of visitedDirs) {
      nextWatched.set(dir, dirStatToken(dir));
    }
    this.watchedDirs = nextWatched;
    this.watchedTruncated = truncated;
    this.fileNamesDirty = false;
    return parsed;
  }

  private watchedDirsChanged(): boolean {
    if (this.watchedTruncated) {
      return true;
    }
    for (const [dir, prev] of this.watchedDirs) {
      if (dirStatToken(dir) !== prev) {
        return true;
      }
    }
    return false;
  }

  /** The project's current file list: returns the cached list in O(watchedDirs)
   *  stat checks when no directory changed, and re-parses immediately when a
   *  file/dir was created or removed (including within the same tick). */
  private currentFileNames(): string[] {
    if (!this.fileNamesDirty && !this.watchedDirsChanged()) {
      return this.cachedFileNames;
    }
    try {
      this.parseProjectFiles();
      return this.cachedFileNames;
    } catch {
      this.fileNamesDirty = false;
      return this.cachedFileNames;
    }
  }

  async whenReady(): Promise<void> {
    // Parity with the LSP transport's readiness gate; the in-process service
    // has no async indexing, so priming the program is the whole wait.
    if (!this.disposed) {
      this.service.getProgram();
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    try {
      this.service.dispose();
    } catch {
      // a double-disposed registry must not make dispose itself throw
    }
  }

  async completeMembers(cursor: SourceCursor): Promise<CompletionMember[]> {
    if (this.disposed) {
      return [];
    }
    try {
      const loc = this.locate(cursor);
      if (!loc) {
        return [];
      }
      const completions = this.service.getCompletionsAtPosition(loc.file, loc.offset, {});
      // The member-set contract holds at member-access sites only; a fresh
      // position returns the in-scope world (1000+ entries), which is not a
      // member surface. The service's own flag is the gate.
      if (!completions || completions.isMemberCompletion !== true) {
        return [];
      }
      const members: CompletionMember[] = [];
      let resolved = 0;
      for (const entry of completions.entries) {
        const kind = tsElementMemberKind(entry.kind);
        if (kind === undefined) {
          continue; // loose inferred suggestion or keyword: never a member
        }
        let display: string | undefined;
        if (resolved < DETAIL_RESOLVE_CAP) {
          resolved++;
          try {
            const details = this.service.getCompletionEntryDetails(
              loc.file,
              loc.offset,
              entry.name,
              undefined,
              entry.source,
              undefined,
              entry.data,
            );
            if (details) {
              display = this.ts.displayPartsToString(details.displayParts);
            }
          } catch {
            // detail is best-effort; the member stays, signature-less
          }
        }
        members.push(toTsCompletionMember(entry.name, display, kind));
      }
      return members;
    } catch {
      return [];
    }
  }

  async hoverSurface(cursor: SourceCursor): Promise<HoverSurface | undefined> {
    if (this.disposed) {
      return undefined;
    }
    try {
      const loc = this.locate(cursor);
      if (!loc) {
        return undefined;
      }
      const info = this.service.getQuickInfoAtPosition(loc.file, loc.offset);
      if (!info) {
        return undefined;
      }
      // The signature is the quickinfo display text VERBATIM (contract), not a
      // re-render; doc is the documentation text. example never (signatures-only).
      const signature = this.ts.displayPartsToString(info.displayParts).trim();
      if (signature.length === 0) {
        return undefined;
      }
      const surface: HoverSurface = { signature };
      const doc = this.ts.displayPartsToString(info.documentation).trim();
      if (doc.length > 0) {
        surface.doc = doc;
      }
      return surface;
    } catch {
      return undefined;
    }
  }

  async definition(cursor: SourceCursor): Promise<DefinitionLocation | undefined> {
    if (this.disposed) {
      return undefined;
    }
    try {
      const loc = this.locate(cursor);
      if (!loc) {
        return undefined;
      }
      // getDefinitionAndBoundSpan's textSpan is already the declaration NAME
      // span (never the doc comment or body), which is what a follow-up
      // hoverSurface/membersOfType at the returned cursor needs.
      const def = this.service.getDefinitionAndBoundSpan(loc.file, loc.offset)?.definitions?.[0];
      if (!def) {
        return undefined;
      }
      const text = this.fileText(path.resolve(def.fileName));
      if (text === undefined) {
        return undefined;
      }
      const start = positionAt(text, def.textSpan.start);
      const end = positionAt(text, def.textSpan.start + def.textSpan.length);
      return {
        uri: pathToFileURL(def.fileName).href,
        range: {
          startLine: start.line,
          startCharacter: start.character,
          endLine: end.line,
          endCharacter: end.character,
        },
      };
    } catch {
      return undefined;
    }
  }

  /** Where the PROGRAM uses the symbol under the cursor. Program, not
   *  workspace: the language service only ever sees the files this tsconfig
   *  includes plus what they import, so a call site in a sibling project of a
   *  monorepo is invisible here and a caller wanting it must build the extractor
   *  at a root whose tsconfig reaches it.
   *
   *  `findReferences` rather than `getReferencesAtPosition`, which is the
   *  shorter call: the service has no includeDeclaration flag of its own (it
   *  always returns the declaration among the hits), so the flag is the
   *  transport's to honor or it does not exist at all, and only the grouped form
   *  says WHICH hit is the declaration. Not via the entry's `isDefinition`,
   *  which typescript 5.9 leaves undefined on every entry of a search started
   *  from a use site (measured): the group's own `definition` span is what
   *  carries it, and a search that spans an interface and its implementers
   *  returns one group per declaration.
   *
   *  Matching each entry against its OWN group's definition is not enough,
   *  though, and that is the shape this leg got wrong first. An overload set and
   *  a merged interface both put SEVERAL declarations in ONE group, so a
   *  per-group match drops one of them and hands the other back as a usage. What
   *  the caller then shows the model is a signature line offered as an example
   *  of how the repo CALLS the symbol, which is the opposite of this leg's
   *  purpose. So the declaration set is every group's definition span plus
   *  whatever `getDefinitionAtPosition` names at the cursor, which is the only
   *  thing that sees the second overload. */
  async references(cursor: SourceCursor, query?: ReferenceQuery): Promise<ReferenceLocation[]> {
    if (this.disposed) {
      return [];
    }
    try {
      const loc = this.locate(cursor);
      if (!loc) {
        return [];
      }
      const groups = this.service.findReferences(loc.file, loc.offset) ?? [];
      // Every declaration this symbol has, from both sources, keyed by
      // (resolved file, span start). `getDefinitionAtPosition` is what covers
      // the overload set and the merged interface; the group definitions cover
      // the interface-and-implementers spread.
      const declarations = new Set<string>();
      const declKey = (file: string, start: number): string => `${path.resolve(file)}\u0000${start}`;
      for (const group of groups) {
        if (group.definition !== undefined) {
          declarations.add(declKey(group.definition.fileName, group.definition.textSpan.start));
        }
      }
      // Guarded, because this is the one call here that a partial language
      // service may not implement, and losing the overload case is a smaller
      // failure than losing the whole answer.
      const atCursor =
        typeof this.service.getDefinitionAtPosition === "function"
          ? (this.service.getDefinitionAtPosition(loc.file, loc.offset) ?? [])
          : [];
      for (const def of atCursor) {
        declarations.add(declKey(def.fileName, def.textSpan.start));
      }
      // The span offsets are per FILE, so each hit file is read once and its
      // text held for the whole answer: a symbol with 200 call sites in 3 files
      // would otherwise pay 200 reads to convert 200 offsets.
      const texts = new Map<string, string | undefined>();
      const out: ReferenceLocation[] = [];
      for (const group of groups) {
        for (const entry of group.references) {
          const isDeclaration =
            entry.isDefinition === true || declarations.has(declKey(entry.fileName, entry.textSpan.start));
          if (isDeclaration && query?.includeDeclaration !== true) {
            continue;
          }
          const file = path.resolve(entry.fileName);
          if (!texts.has(file)) {
            texts.set(file, this.fileText(file));
          }
          const text = texts.get(file);
          if (text === undefined) {
            continue; // a hit in a file that vanished under us: drop it, never guess a position
          }
          const start = positionAt(text, entry.textSpan.start);
          const end = positionAt(text, entry.textSpan.start + entry.textSpan.length);
          out.push({
            uri: pathToFileURL(entry.fileName).href,
            line: start.line,
            character: start.character,
            endLine: end.line,
            endCharacter: end.character,
          });
        }
      }
      return capReferences(out, query?.maxResults);
    } catch {
      return [];
    }
  }

  // Always dark for TS: signatures-only injection is a locked scope decision,
  // not a missing feature. prefer is deliberately ignored.
  async example(_cursor: SourceCursor, _prefer?: string): Promise<string | undefined> {
    return undefined;
  }

  async qualifyImport(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    if (this.disposed) {
      return undefined;
    }
    try {
      const loc = this.locate(cursor);
      if (!loc) {
        return undefined;
      }
      const text = this.fileText(loc.file);
      if (text === undefined) {
        return undefined;
      }
      // Only a REAL unresolved-name diagnostic under the identifier qualifies:
      // getCodeFixesAtPosition trusts the caller's error codes and happily
      // offers import fixes for a name that already resolves, so the
      // diagnostic check is what makes "already resolves -> undefined" hold.
      const word = this.identifierSpan(text, loc.offset);
      const diag = this.service
        .getSemanticDiagnostics(loc.file)
        .find(
          (d) =>
            UNRESOLVED_NAME_CODES.has(d.code) &&
            d.start !== undefined &&
            d.length !== undefined &&
            d.start < word.end &&
            d.start + d.length > word.start,
        );
      if (!diag || diag.start === undefined || diag.length === undefined) {
        return undefined;
      }
      const fixes = this.service.getCodeFixesAtPosition(
        loc.file,
        diag.start,
        diag.start + diag.length,
        [diag.code],
        this.ts.getDefaultFormatCodeSettings("\n"),
        {},
      );
      // Deterministic means UNAMBIGUOUS: one candidate module, one file, one
      // edit. The service repeats an identical fix per triggering code, so
      // ambiguity is counted over distinct descriptions, not raw fixes.
      const importFixes = fixes.filter((f) => f.fixName === "import");
      if (new Set(importFixes.map((f) => f.description)).size !== 1) {
        return undefined;
      }
      const changes = importFixes[0].changes;
      if (changes.length !== 1 || path.resolve(changes[0].fileName) !== loc.file || changes[0].textChanges.length !== 1) {
        return undefined;
      }
      const edit = changes[0].textChanges[0];
      const start = positionAt(text, edit.span.start);
      const end = positionAt(text, edit.span.start + edit.span.length);
      return {
        range: {
          startLine: start.line,
          startCharacter: start.character,
          endLine: end.line,
          endCharacter: end.character,
        },
        newText: edit.newText,
      };
    } catch {
      return undefined;
    }
  }

  async membersOfType(defCursor: SourceCursor): Promise<CompletionMember[]> {
    if (this.disposed) {
      return [];
    }
    try {
      const loc = this.locate(defCursor);
      if (!loc) {
        return [];
      }
      const program = this.service.getProgram();
      const sourceFile = program?.getSourceFile(loc.file);
      if (!program || !sourceFile) {
        return [];
      }
      const decl = this.enclosingTypeDeclaration(sourceFile, loc.offset);
      if (!decl || !decl.name) {
        return [];
      }
      const checker = program.getTypeChecker();
      const symbol = checker.getSymbolAtLocation(decl.name);
      if (!symbol) {
        return [];
      }
      // Type-scoped via the checker (contract): getPropertiesOfType resolves
      // the APPARENT member set, so extends chains contribute inherited
      // members that a syntactic documentSymbol descent would miss. EXCEPT
      // enums: an enum symbol's declared type is the union of its member
      // literal types, whose apparent properties are Number.prototype
      // (toFixed, ...), not the variants - the enum's own members are the
      // EXPORTS of the enum symbol, so they take their own path.
      const props = this.ts.isEnumDeclaration(decl)
        ? Array.from(symbol.exports?.values() ?? [])
        : checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol));
      const members: CompletionMember[] = [];
      for (const prop of props) {
        if (this.isNonPublic(prop)) {
          continue;
        }
        const kind = this.symbolMemberKind(prop);
        const propDecl = prop.declarations?.[0] ?? prop.valueDeclaration;
        const propType = checker.getTypeOfSymbolAtLocation(prop, propDecl ?? decl.name);
        let signature: string | undefined;
        if (kind === "method" || kind === "function") {
          const call = propType.getCallSignatures()[0];
          signature = call ? `${prop.name}${checker.signatureToString(call)}` : undefined;
        } else {
          signature = `${prop.name}: ${checker.typeToString(propType)}`;
        }
        const member: CompletionMember = { name: prop.name, kind };
        if (signature !== undefined) {
          member.signature = signature;
        }
        members.push(member);
      }
      return members;
    } catch {
      return [];
    }
  }

  /** Checker-backed `readonly` and `?` (optional) flags for public properties
   *  of the type declared at `defCursor`. Kept separate from `membersOfType`
   *  so `membersOfType`'s rendered signature strings stay byte-identical with
   *  extension contracts (`blind-v9-extractor`). */
  fieldModifiersOfType(defCursor: SourceCursor): Map<string, { isReadonly: boolean; isOptional: boolean }> {
    const out = new Map<string, { isReadonly: boolean; isOptional: boolean }>();
    if (this.disposed) {
      return out;
    }
    try {
      const loc = this.locate(defCursor);
      if (!loc) {
        return out;
      }
      const program = this.service.getProgram();
      const sourceFile = program?.getSourceFile(loc.file);
      if (!program || !sourceFile) {
        return out;
      }
      const decl = this.enclosingTypeDeclaration(sourceFile, loc.offset);
      if (!decl || !decl.name || this.ts.isEnumDeclaration(decl)) {
        return out;
      }
      const checker = program.getTypeChecker();
      const symbol = checker.getSymbolAtLocation(decl.name);
      if (!symbol) {
        return out;
      }
      const props = checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(symbol));
      const internalTs = this.ts as unknown as {
        CheckFlags?: { Readonly?: number; Mapped?: number };
      };
      const readonlyCheckFlag = internalTs.CheckFlags?.Readonly ?? 8;
      const mappedCheckFlag = internalTs.CheckFlags?.Mapped ?? 262144;
      for (const prop of props) {
        if (this.isNonPublic(prop)) {
          continue;
        }
        const isOptional = (prop.flags & this.ts.SymbolFlags.Optional) !== 0;
        const propInternal = prop as unknown as {
          checkFlags?: number;
          links?: { checkFlags?: number };
        };
        const checkFlags = propInternal.links?.checkFlags ?? propInternal.checkFlags ?? 0;
        let isReadonly: boolean;
        if ((checkFlags & mappedCheckFlag) !== 0) {
          // Mapped transient symbols (e.g. `Readonly<T>`, `-readonly`) carry
          // their resolved readonly state in CheckFlags rather than AST decls.
          isReadonly = (checkFlags & readonlyCheckFlag) !== 0;
        } else {
          const decls = [
            ...(prop.declarations ?? []),
            ...(prop.valueDeclaration !== undefined ? [prop.valueDeclaration] : []),
          ];
          isReadonly =
            (checkFlags & readonlyCheckFlag) !== 0 ||
            decls.some((d) => (this.ts.getCombinedModifierFlags(d) & this.ts.ModifierFlags.Readonly) !== 0);
        }
        out.set(prop.name, { isReadonly, isOptional });
      }
      return out;
    } catch {
      return out;
    }
  }

  /** The by-name resolution leg: a bare type NAME -> the cursor at its
   *  declaration's name token. The product transport's headless sibling, and it
   *  answers from `getNavigateToItems` - the same source the TypeScript
   *  extension's own workspace-symbol provider uses, so the two transports see
   *  the same hit list.
   *
   *  navto is fuzzy by design: a query for "Tile" also returns TileSite and
   *  tileFromMorton, under `matchKind` "prefix"/"substring"/"camelCase". Only an
   *  exact case-sensitive match is a candidate, and only a TYPE kind - a
   *  same-named function is not the thing a construction surface was asked for.
   *
   *  A `.d.ts` hit is kept but ranked BELOW real source, the analogue of the C#
   *  leg preferring a workspace location over decompiled metadata: a project
   *  that emits declarations otherwise reports its own class twice and refuses
   *  itself. When only the declaration exists (an ambient or packaged type) it
   *  is still the answer.
   *
   *  THE CURSOR IS MOVED TO THE NAME TOKEN, and that is not cosmetic. Unlike
   *  every workspace/symbol server this project talks to, navto's `textSpan` is
   *  the whole DECLARATION: measured against a real language service, `Tile` in
   *  `export class Tile` answers character 0, which is the `export` keyword.
   *  `membersOfType` survives that (it walks up the AST from any offset inside
   *  the declaration) but `hoverSurface` does not - asked at `export` it
   *  answers about the keyword, so a caller reaching for the type's own
   *  signature gets nothing. The name position comes off the declaration NODE,
   *  never a text search of the span. */
  async resolveTypeCursorByName(name: string, hint?: TypeNameHint): Promise<SourceCursor | undefined> {
    if (this.disposed) {
      return undefined;
    }
    try {
      const hits = this.service
        .getNavigateToItems(name, NAVTO_MAX_RESULTS)
        .filter((i) => i.name === name && i.matchKind === "exact" && TS_TYPE_ELEMENT_KINDS.has(i.kind));
      const source = hits.filter((i) => !i.fileName.endsWith(".d.ts"));
      const program = this.service.getProgram();
      const candidates: WorkspaceSymbolCandidate[] = [];
      for (const hit of source.length > 0 ? source : hits) {
        const file = path.resolve(hit.fileName);
        const text = this.fileText(file);
        if (text === undefined) {
          continue;
        }
        const sourceFile = program?.getSourceFile(file);
        const decl = sourceFile ? this.enclosingTypeDeclaration(sourceFile, hit.textSpan.start) : undefined;
        const nameStart = decl?.name?.getStart(sourceFile);
        const at = positionAt(text, nameStart ?? hit.textSpan.start);
        candidates.push({
          name: hit.name,
          role: "container",
          containerName: hit.containerName ?? "",
          uri: pathToFileURL(hit.fileName).href,
          line: at.line,
          character: at.character,
        });
      }
      return selectSoleTypeCursor(candidates, name, hint);
    } catch {
      return undefined;
    }
  }

  // ---- internals ----

  private fileText(file: string): string | undefined {
    return this.overlays.get(file)?.text ?? this.ts.sys.readFile(file);
  }

  /** The hierarchical symbol tree for a file, in the LSP DocumentSymbol shape.
   *  ORACLE/RIG ONLY, the sibling of the C# and Rust transports' accessor: the
   *  measurement rig has no vscode command API, and `resolvePrefill`'s RECEIVER
   *  leg reads `resolved.symbols` and degrades to nothing without it.
   *
   *  Built from `getNavigationTree`, the same source the TypeScript extension's
   *  own symbol provider uses, so the rig sees what the product sees.
   *
   *  KIND NUMBERING IS THE LSP'S, not vscode's - every transport's accessor
   *  answers in the LSP's so one translation in the rig serves all three. */
  async documentSymbols(uri: string): Promise<unknown> {
    const file = canonicalFsPath(fileURLToPath(uri));
    const sourceFile = this.service.getProgram()?.getSourceFile(file);
    if (!sourceFile) {
      return [];
    }
    const at = (pos: number) => {
      const lc = sourceFile.getLineAndCharacterOfPosition(pos);
      return { line: lc.line, character: lc.character };
    };
    // ScriptElementKind is a STRING enum; only the kinds a container walk can
    // act on are mapped, and anything else answers Variable rather than a
    // guessed container - naming a non-container as one would put a module's
    // name where a type's belongs.
    const LSP_KIND: Record<string, number> = {
      class: 5, interface: 11, enum: 10, "enum member": 22, type: 26,
      method: 6, function: 12, property: 7, getter: 7, setter: 7,
      constructor: 9, module: 2, var: 13, let: 13, const: 14, parameter: 13,
    };
    const walk = (node: tsTypes.NavigationTree): unknown => {
      const span = node.spans[0] ?? { start: 0, length: 0 };
      const nameSpan = node.nameSpan ?? span;
      return {
        name: node.text,
        kind: LSP_KIND[node.kind] ?? 13,
        range: { start: at(span.start), end: at(span.start + span.length) },
        selectionRange: { start: at(nameSpan.start), end: at(nameSpan.start + nameSpan.length) },
        children: (node.childItems ?? []).map(walk),
      };
    };
    const root = this.service.getNavigationTree(file);
    // The root node is the SOURCE FILE itself; the product's provider returns
    // its children, so returning the root would wrap every real symbol in a
    // container enclosing the whole document.
    return (root?.childItems ?? []).map(walk);
  }

  /** Backward-compatible alias for `documentSymbols(uri)`. */
  async documentSymbolsForTest(uri: string): Promise<unknown> {
    return this.documentSymbols(uri);
  }

  private locate(cursor: SourceCursor): { file: string; offset: number } | undefined {
    const file = canonicalFsPath(fileURLToPath(cursor.uri));
    const text = this.fileText(file);
    if (text === undefined) {
      return undefined;
    }
    const lines = text.split("\n");
    if (cursor.line < 0 || cursor.line >= lines.length) {
      return undefined;
    }
    let offset = 0;
    for (let l = 0; l < cursor.line; l++) {
      offset += lines[l].length + 1;
    }
    return { file, offset: offset + Math.min(Math.max(cursor.character, 0), lines[cursor.line].length) };
  }

  private identifierSpan(text: string, offset: number): { start: number; end: number } {
    const isWord = (c: string) => /[A-Za-z0-9_$]/.test(c);
    let start = offset;
    while (start > 0 && isWord(text[start - 1])) {
      start--;
    }
    let end = offset;
    while (end < text.length && isWord(text[end])) {
      end++;
    }
    return { start, end };
  }

  /** The innermost class/interface/enum/type-alias declaration whose span
   *  contains the offset; undefined when the cursor is not within a type
   *  declaration (a function, a blank line) - the honest degrade. */
  private enclosingTypeDeclaration(
    sourceFile: tsTypes.SourceFile,
    offset: number,
  ): (tsTypes.Declaration & { name?: tsTypes.Identifier }) | undefined {
    const ts = this.ts;
    let deepest: tsTypes.Node = sourceFile;
    const visit = (node: tsTypes.Node): void => {
      if (node.getStart(sourceFile) <= offset && offset < node.end) {
        deepest = node;
        ts.forEachChild(node, visit);
      }
    };
    ts.forEachChild(sourceFile, visit);
    let node: tsTypes.Node | undefined = deepest;
    while (node) {
      if (
        ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isTypeAliasDeclaration(node)
      ) {
        return node as tsTypes.Declaration & { name?: tsTypes.Identifier };
      }
      node = node.parent;
    }
    return undefined;
  }

  /** Public visibility per the checker's modifier flags; #private names carry
   *  no modifier but mangle to __#, so both spellings are excluded. The
   *  checker also escapes symbol-keyed and computed members to internal names
   *  (`__@iterator@12`, and exactly `__computed`) - those are not spellable
   *  member names (`x.__@iterator@12()` is not TypeScript), so emitting them
   *  would fabricate a member; same filter family. `__computed` matches
   *  EXACTLY: a legitimate member the user named `__computedTotal` must
   *  surface. */
  private isNonPublic(symbol: tsTypes.Symbol): boolean {
    if (
      symbol.name.startsWith("__#") ||
      symbol.name.startsWith("#") ||
      symbol.name.startsWith("__@") ||
      symbol.name === "__computed"
    ) {
      return true;
    }
    const nonPublic = this.ts.ModifierFlags.Private | this.ts.ModifierFlags.Protected;
    return (symbol.declarations ?? []).some(
      (d) => (this.ts.getCombinedModifierFlags(d) & nonPublic) !== 0,
    );
  }

  private symbolMemberKind(symbol: tsTypes.Symbol): MemberKind {
    const flags = symbol.flags;
    const ts = this.ts;
    if (flags & ts.SymbolFlags.Method) {
      return "method";
    }
    if (flags & (ts.SymbolFlags.Property | ts.SymbolFlags.GetAccessor | ts.SymbolFlags.SetAccessor | ts.SymbolFlags.EnumMember)) {
      return "field";
    }
    if (flags & ts.SymbolFlags.Function) {
      return "function";
    }
    return "other";
  }
}
