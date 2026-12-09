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
import type {
  CallHierarchyCapable,
  CallHierarchyIncomingCall,
  CallHierarchyItem,
  LspRange,
} from "./callHierarchyLsp";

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

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_LOOKUP = new Map<string, number>([...VLQ_CHARS].map((c, idx) => [c, idx]));

/** Pure Source Map v3 reverse lookup: given a `.d.ts.map` JSON and a target
 *  `(sourceIndex, origLine0, origCol0)`, find the closest generated
 *  `(genLine0, genCol0)` position in the `.d.ts` file. */
function findGeneratedPosInSourceMap(
  mappings: string,
  targetSourceIdx: number,
  targetLine0: number,
  targetCol0: number,
): { line: number; character: number } | undefined {
  let genLine = 0;
  let genCol = 0;
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let best: { line: number; character: number; dist: number } | undefined;

  let i = 0;
  const decodeVlq = (): number | undefined => {
    let result = 0;
    let shift = 0;
    while (i < mappings.length) {
      const digit = VLQ_LOOKUP.get(mappings[i++]);
      if (digit === undefined) {
        return undefined;
      }
      result += (digit & 31) << shift;
      if ((digit & 32) === 0) {
        const neg = (result & 1) === 1;
        const val = result >> 1;
        return neg ? -val : val;
      }
      shift += 5;
    }
    return undefined;
  };

  while (i < mappings.length) {
    const ch = mappings[i];
    if (ch === ";") {
      genLine++;
      genCol = 0;
      i++;
      continue;
    }
    if (ch === ",") {
      i++;
      continue;
    }
    const dGenCol = decodeVlq();
    if (dGenCol === undefined) {
      break;
    }
    genCol += dGenCol;
    if (i < mappings.length && mappings[i] !== "," && mappings[i] !== ";") {
      const dSrc = decodeVlq();
      const dOrigLine = decodeVlq();
      const dOrigCol = decodeVlq();
      if (dSrc === undefined || dOrigLine === undefined || dOrigCol === undefined) {
        break;
      }
      srcIdx += dSrc;
      origLine += dOrigLine;
      origCol += dOrigCol;
      // Optional 5th field (name index) — consume if present.
      if (i < mappings.length && mappings[i] !== "," && mappings[i] !== ";") {
        decodeVlq();
      }
      if (srcIdx === targetSourceIdx && origLine === targetLine0) {
        const dist = Math.abs(origCol - targetCol0);
        if (best === undefined || dist < best.dist) {
          best = { line: genLine, character: genCol, dist };
          if (dist === 0) {
            return { line: genLine, character: genCol };
          }
        }
      }
    }
  }
  return best !== undefined ? { line: best.line, character: best.character } : undefined;
}

const TS_LSP_SYMBOL_KIND: Readonly<Record<string, number>> = {
  class: 5,
  interface: 11,
  enum: 10,
  "enum member": 22,
  type: 26,
  method: 6,
  function: 12,
  property: 7,
  getter: 7,
  setter: 7,
  constructor: 9,
  module: 2,
  script: 1,
  var: 13,
  let: 13,
  const: 14,
  parameter: 13,
};

export class TsLsExtractor implements SurfaceExtractor, CallHierarchyCapable {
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
  private readonly configFilePath: string | undefined;
  private readonly projectRoot: string;
  private readonly refConfigCache = new Map<string, tsTypes.ParsedCommandLine | undefined>();
  private cachedFileNames: string[] = [];
  private watchedDirs = new Map<string, string>();
  private watchedTruncated = false;
  private fileNamesDirty = false;

  private constructor(
    private readonly ts: TsModule,
    projectRoot: string,
    explicitConfigPath?: string,
  ) {
    this.projectRoot = canonicalFsPath(projectRoot);
    const defaultTsConfig = path.join(this.projectRoot, "tsconfig.json");
    const defaultJsConfig = path.join(this.projectRoot, "jsconfig.json");
    let configPath = explicitConfigPath !== undefined ? canonicalFsPath(explicitConfigPath) : defaultTsConfig;
    let configExists = ts.sys.fileExists(configPath);
    let isJsConfig = false;

    if (!configExists && explicitConfigPath !== undefined) {
      const err = new Error(`tsconfig at ${configPath} does not exist`);
      err.name = "TsConfigError";
      throw err;
    }
    if (!configExists && explicitConfigPath === undefined && ts.sys.fileExists(defaultJsConfig)) {
      configPath = defaultJsConfig;
      configExists = true;
      isJsConfig = true;
    }

    // A MISSING tsconfig/jsconfig runs under JS-friendly defaults (`allowJs: true`)
    // so plain JavaScript projects work out of the box. A config file that EXISTS
    // (or was explicitly referenced) but cannot be read or parsed is a named
    // start-time rejection: silently answering under options the project did not
    // choose (paths, jsx, strict all lost) would make every later surface differ
    // from the project's truth.
    let rawConfigData: unknown;
    if (configExists) {
      const config = ts.readConfigFile(configPath, ts.sys.readFile);
      if (config.error) {
        throw tsConfigError(ts, configPath, [config.error]);
      }
      const cfgObj = (config.config ?? {}) as Record<string, unknown>;
      if (isJsConfig) {
        const prevOpts =
          cfgObj.compilerOptions !== null && typeof cfgObj.compilerOptions === "object"
            ? (cfgObj.compilerOptions as Record<string, unknown>)
            : {};
        rawConfigData = {
          ...cfgObj,
          compilerOptions: { allowJs: true, checkJs: false, ...prevOpts },
        };
      } else {
        rawConfigData = cfgObj;
      }
      this.configFilePath = configPath;
    } else {
      rawConfigData = { compilerOptions: { allowJs: true, checkJs: false } };
      this.configFilePath = undefined;
    }
    this.configData = rawConfigData;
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
    const hasProjectRefs =
      Array.isArray(parsed.projectReferences) &&
      parsed.projectReferences.length > 0 &&
      typeof ts.getParsedCommandLineOfConfigFile === "function";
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
      ...(hasProjectRefs
        ? {
            getProjectReferences: () => parsed.projectReferences,
            getParsedCommandLine: (fileName: string) => this.readReferencedConfig(fileName),
            useSourceOfProjectReferenceRedirect: () => true,
            useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
            ...(typeof ts.sys.realpath === "function" ? { realpath: ts.sys.realpath } : {}),
          }
        : {}),
    };
    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  private readReferencedConfig(fileName: string): tsTypes.ParsedCommandLine | undefined {
    const key = canonicalFsPath(fileName);
    if (this.refConfigCache.has(key)) {
      return this.refConfigCache.get(key);
    }
    try {
      const parsed = this.ts.getParsedCommandLineOfConfigFile(key, undefined, {
        useCaseSensitiveFileNames: this.ts.sys.useCaseSensitiveFileNames,
        readDirectory: this.ts.sys.readDirectory,
        fileExists: this.ts.sys.fileExists,
        readFile: this.ts.sys.readFile,
        getCurrentDirectory: this.ts.sys.getCurrentDirectory,
        onUnRecoverableConfigFileDiagnostic: () => {},
      });
      this.refConfigCache.set(key, parsed);
      return parsed;
    } catch {
      this.refConfigCache.set(key, undefined);
      return undefined;
    }
  }

  static async start(opts: { projectRoot: string; configPath?: string; ts?: unknown }): Promise<TsLsExtractor> {
    const ts = (opts.ts as TsModule | undefined) ?? resolveProjectTs(opts.projectRoot);
    if (!ts || typeof ts.createLanguageService !== "function") {
      const err = new Error(
        `no typescript package resolvable walking up from ${opts.projectRoot} and none injected; ` +
          `refusing a bundled fallback (version honesty)`,
      );
      err.name = "TsResolveError";
      throw err;
    }
    const extractor = new TsLsExtractor(
      ts,
      path.resolve(opts.projectRoot),
      opts.configPath !== undefined ? path.resolve(opts.configPath) : undefined,
    );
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
    this.refConfigCache.clear();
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
    const configBaseDir = this.configFilePath !== undefined ? path.dirname(this.configFilePath) : this.projectRoot;
    const parsed =
      this.configFilePath !== undefined
        ? this.ts.parseJsonConfigFileContent(this.configData, hostSys, configBaseDir, undefined, this.configFilePath)
        : this.ts.parseJsonConfigFileContent(this.configData, hostSys, configBaseDir);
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

  private isCheckerPrimitiveType(
    checker: tsTypes.TypeChecker,
    rootType: tsTypes.Type,
  ): boolean {
    const tf = this.ts.TypeFlags;
    const primMask =
      tf.StringLike |
      tf.NumberLike |
      tf.BooleanLike |
      tf.BigIntLike |
      tf.ESSymbolLike |
      tf.Void |
      tf.Undefined |
      tf.Null |
      tf.Never |
      tf.Unknown;
    const constraintMask =
      tf.TypeParameter | tf.Conditional | tf.IndexedAccess | tf.Substitution;
    const visiting = new Set<tsTypes.Type>();
    const memo = new Map<tsTypes.Type, boolean>();

    const isPrim = (t: tsTypes.Type): boolean => {
      const cached = memo.get(t);
      if (cached !== undefined) {
        return cached;
      }
      if (visiting.has(t)) {
        return false;
      }
      visiting.add(t);
      let result = false;
      if ((t.flags & primMask) !== 0 && (t.flags & tf.Object) === 0 && (t.flags & tf.Intersection) === 0) {
        result = true;
      } else if (t.isUnion()) {
        result = t.types.length > 0 && t.types.every(isPrim);
      } else if ((t.flags & constraintMask) !== 0) {
        const base = checker.getBaseConstraintOfType(t);
        if (base !== undefined && base !== t) {
          result = isPrim(base);
        }
      }
      visiting.delete(t);
      memo.set(t, result);
      return result;
    };

    return isPrim(rootType);
  }

  /** True when `defCursor` names a `type` alias whose resolved checker type (or
   *  base constraint for generic/conditional/indexed aliases) is purely
   *  primitive or a union of primitives/literals. */
  isPrimitiveAliasType(defCursor: SourceCursor): boolean {
    if (this.disposed) {
      return false;
    }
    try {
      const loc = this.locate(defCursor);
      if (!loc) {
        return false;
      }
      const program = this.service.getProgram();
      const sourceFile = program?.getSourceFile(loc.file);
      if (!program || !sourceFile) {
        return false;
      }
      const decl = this.enclosingTypeDeclaration(sourceFile, loc.offset);
      if (!decl || !decl.name || !this.ts.isTypeAliasDeclaration(decl)) {
        return false;
      }
      const checker = program.getTypeChecker();
      const symbol = checker.getSymbolAtLocation(decl.name);
      if (!symbol) {
        return false;
      }
      return this.isCheckerPrimitiveType(checker, checker.getDeclaredTypeOfSymbol(symbol));
    } catch {
      return false;
    }
  }

  /** Property/method names contributed SOLELY by primitive prototype branches
   *  (`String.prototype`, `Number.prototype`, `Boolean.prototype`, etc.) of a
   *  branded/opaque primitive `type` alias (e.g. `string & { readonly __brand: "id" }`),
   *  preserving every own member declared on the non-primitive object branch(es). */
  primitivePrototypeMemberNames(defCursor: SourceCursor): Set<string> {
    const empty = new Set<string>();
    if (this.disposed) {
      return empty;
    }
    try {
      const loc = this.locate(defCursor);
      if (!loc) {
        return empty;
      }
      const program = this.service.getProgram();
      const sourceFile = program?.getSourceFile(loc.file);
      if (!program || !sourceFile) {
        return empty;
      }
      const decl = this.enclosingTypeDeclaration(sourceFile, loc.offset);
      if (!decl || !decl.name || !this.ts.isTypeAliasDeclaration(decl)) {
        return empty;
      }
      const checker = program.getTypeChecker();
      const symbol = checker.getSymbolAtLocation(decl.name);
      if (!symbol) {
        return empty;
      }
      const tf = this.ts.TypeFlags;
      const constraintMask =
        tf.TypeParameter | tf.Conditional | tf.IndexedAccess | tf.Substitution;
      const visiting = new Set<tsTypes.Type>();

      const collectProtoNames = (t: tsTypes.Type): Set<string> => {
        if (visiting.has(t)) {
          return new Set<string>();
        }
        visiting.add(t);
        try {
          if (this.isCheckerPrimitiveType(checker, t)) {
            return new Set(checker.getPropertiesOfType(t).map((p) => p.name));
          }
          if ((t.flags & constraintMask) !== 0) {
            const base = checker.getBaseConstraintOfType(t);
            if (base !== undefined && base !== t) {
              return collectProtoNames(base);
            }
          }
          if (t.isIntersection()) {
            const primArms: tsTypes.Type[] = [];
            const otherArms: tsTypes.Type[] = [];
            for (const arm of t.types) {
              if (this.isCheckerPrimitiveType(checker, arm)) {
                primArms.push(arm);
              } else {
                otherArms.push(arm);
              }
            }
            if (primArms.length === 0) {
              return new Set<string>();
            }
            const protoNames = new Set<string>();
            for (const arm of primArms) {
              for (const prop of checker.getPropertiesOfType(arm)) {
                protoNames.add(prop.name);
              }
            }
            const ownNames = new Set<string>();
            for (const arm of otherArms) {
              const nestedProto = collectProtoNames(arm);
              for (const prop of checker.getPropertiesOfType(arm)) {
                if (!nestedProto.has(prop.name)) {
                  ownNames.add(prop.name);
                }
              }
            }
            for (const own of ownNames) {
              protoNames.delete(own);
            }
            return protoNames;
          }
          if (t.isUnion() && t.types.length > 0) {
            const armSets = t.types.map((arm) => collectProtoNames(arm));
            if (armSets.some((s) => s.size === 0)) {
              return new Set<string>();
            }
            const common = new Set<string>();
            for (const name of armSets[0]) {
              if (armSets.every((s) => s.has(name))) {
                common.add(name);
              }
            }
            return common;
          }
          return new Set<string>();
        } finally {
          visiting.delete(t);
        }
      };

      return collectProtoNames(checker.getDeclaredTypeOfSymbol(symbol));
    } catch {
      return empty;
    }
  }

  /** All distinct exact-name type declaration cursors matching `name`, for
   *  CLI-side workspace preference, ambiguity reporting, and `--file`
   *  disambiguation. Returns every exact-name match (including `.d.ts` and
   *  `node_modules`) so the caller applies one unified preference pass across
   *  single and solution-style projects. */
  resolveTypeCandidatesByName(name: string): SourceCursor[] {
    if (this.disposed) {
      return [];
    }
    try {
      const hits = this.service
        .getNavigateToItems(name, NAVTO_MAX_RESULTS)
        .filter((i) => i.name === name && i.matchKind === "exact" && TS_TYPE_ELEMENT_KINDS.has(i.kind));
      const program = this.service.getProgram();
      const dedup = new Map<string, SourceCursor>();
      for (const hit of hits) {
        const file = canonicalFsPath(hit.fileName);
        const text = this.fileText(file);
        if (text === undefined) {
          continue;
        }
        const sourceFile = program?.getSourceFile(file) ?? program?.getSourceFile(path.resolve(hit.fileName));
        const decl = sourceFile ? this.enclosingTypeDeclaration(sourceFile, hit.textSpan.start) : undefined;
        const nameStart = decl?.name?.getStart(sourceFile);
        const at = positionAt(text, nameStart ?? hit.textSpan.start);
        const key = `${file}\u0000${at.line}\u0000${at.character}`;
        if (!dedup.has(key)) {
          dedup.set(key, {
            uri: pathToFileURL(file).href,
            line: at.line,
            character: at.character,
          });
        }
      }
      return [...dedup.values()];
    } catch {
      return [];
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
    const walk = (node: tsTypes.NavigationTree): unknown => {
      // Union all `node.spans` so overloaded functions cover every overload
      // signature AND the implementation body, not only `spans[0]`.
      let rangeStart = 0;
      let rangeEnd = 0;
      if (node.spans.length > 0) {
        rangeStart = node.spans[0].start;
        rangeEnd = node.spans[0].start + node.spans[0].length;
        for (let i = 1; i < node.spans.length; i++) {
          const s = node.spans[i];
          if (s.start < rangeStart) {
            rangeStart = s.start;
          }
          const sEnd = s.start + s.length;
          if (sEnd > rangeEnd) {
            rangeEnd = sEnd;
          }
        }
      }
      const nameSpan = node.nameSpan ?? node.spans[0] ?? { start: 0, length: 0 };
      return {
        name: node.text,
        kind: TS_LSP_SYMBOL_KIND[node.kind] ?? 13,
        range: { start: at(rangeStart), end: at(rangeEnd) },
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

  supportsCallHierarchy(): boolean {
    return (
      !this.disposed &&
      typeof this.service.prepareCallHierarchy === "function" &&
      typeof this.service.provideCallHierarchyIncomingCalls === "function"
    );
  }

  async prepareCallHierarchy(cursor: SourceCursor): Promise<CallHierarchyItem[]> {
    if (this.disposed) {
      throw new Error("TypeScript language service is disposed");
    }
    if (!this.supportsCallHierarchy()) {
      throw new Error("TypeScript language service does not support call hierarchy");
    }
    const loc = this.locate(cursor);
    if (!loc) {
      return [];
    }
    const raw = this.service.prepareCallHierarchy(loc.file, loc.offset);
    if (raw === undefined) {
      return [];
    }
    const list = Array.isArray(raw) ? raw : [raw];
    const out: CallHierarchyItem[] = [];
    for (const item of list) {
      const mapped = this.toCallHierarchyItem(item);
      if (mapped !== undefined) {
        out.push(mapped);
      }
    }
    return out;
  }

  /** True when `uri` is part of this project's TypeScript/JavaScript program. */
  hasSourceFile(uri: string): boolean {
    if (this.disposed) {
      return false;
    }
    try {
      const file = canonicalFsPath(fileURLToPath(uri));
      return this.service.getProgram()?.getSourceFile(file) !== undefined;
    } catch {
      return false;
    }
  }

  /** When a sibling project imports a `.d.ts` declaration emitted from
   *  `item.uri` (via `.d.ts.map`) without direct `references` redirection,
   *  map `item`'s source position onto the `.d.ts` declaration cursor so
   *  `incomingCalls` still finds cross-project callers. */
  findMappedDeclarationItem(item: CallHierarchyItem): CallHierarchyItem | undefined {
    if (this.disposed) {
      return undefined;
    }
    let targetFile: string;
    try {
      targetFile = canonicalFsPath(fileURLToPath(item.uri));
    } catch {
      return undefined;
    }
    const program = this.service.getProgram();
    if (program === undefined) {
      return undefined;
    }
    const targetLine0 = item.selectionRange.start.line;
    const targetCol0 = item.selectionRange.start.character;
    for (const sf of program.getSourceFiles()) {
      if (!sf.fileName.endsWith(".d.ts") || sf.fileName.includes(`${path.sep}node_modules${path.sep}typescript${path.sep}`)) {
        continue;
      }
      const markerIdx = sf.text.lastIndexOf("sourceMappingURL=");
      if (markerIdx < 0) {
        continue;
      }
      const rawUrl = sf.text.slice(markerIdx + "sourceMappingURL=".length).split(/\r?\n/)[0].trim();
      if (rawUrl === "" || rawUrl.startsWith("data:")) {
        continue;
      }
      const sfDir = path.dirname(sf.fileName);
      let decodedUrl = rawUrl;
      try {
        decodedUrl = decodeURIComponent(rawUrl);
      } catch {
        decodedUrl = rawUrl;
      }
      const decodedMapPath = path.resolve(sfDir, decodedUrl);
      const rawMapPath = path.resolve(sfDir, rawUrl);
      const mapPath = fs.existsSync(decodedMapPath) ? decodedMapPath : rawMapPath;
      let mapJson: { sourceRoot?: unknown; sources?: unknown; mappings?: unknown };
      try {
        mapJson = JSON.parse(fs.readFileSync(mapPath, "utf8")) as typeof mapJson;
      } catch {
        continue;
      }
      if (!Array.isArray(mapJson.sources) || typeof mapJson.mappings !== "string") {
        continue;
      }
      const sourceRoot = typeof mapJson.sourceRoot === "string" ? mapJson.sourceRoot : "";
      let decodedSourceRoot = sourceRoot;
      try {
        decodedSourceRoot = decodeURIComponent(sourceRoot);
      } catch {
        decodedSourceRoot = sourceRoot;
      }
      const mapDir = path.dirname(mapPath);
      const srcIdx = mapJson.sources.findIndex((s) => {
        if (typeof s !== "string") {
          return false;
        }
        if (canonicalFsPath(path.resolve(mapDir, sourceRoot, s)) === targetFile) {
          return true;
        }
        let decodedS = s;
        try {
          decodedS = decodeURIComponent(s);
        } catch {
          return false;
        }
        return (
          canonicalFsPath(path.resolve(mapDir, sourceRoot, decodedS)) === targetFile ||
          canonicalFsPath(path.resolve(mapDir, decodedSourceRoot, decodedS)) === targetFile
        );
      });
      if (srcIdx < 0) {
        continue;
      }
      const genPos = findGeneratedPosInSourceMap(mapJson.mappings, srcIdx, targetLine0, targetCol0);
      if (genPos === undefined) {
        continue;
      }
      const dtsFile = canonicalFsPath(sf.fileName);
      const dtsUri = pathToFileURL(dtsFile).href;
      const dtsLoc = this.locate({ uri: dtsUri, line: genPos.line, character: genPos.character });
      if (dtsLoc !== undefined) {
        const prepared = this.service.prepareCallHierarchy(dtsLoc.file, dtsLoc.offset);
        const first = Array.isArray(prepared) ? prepared[0] : prepared;
        if (first !== undefined) {
          const mapped = this.toCallHierarchyItem(first);
          if (mapped !== undefined) {
            return mapped;
          }
        }
      }
      return {
        ...item,
        uri: dtsUri,
        range: { start: genPos, end: { line: genPos.line, character: genPos.character + item.name.length } },
        selectionRange: { start: genPos, end: { line: genPos.line, character: genPos.character + item.name.length } },
      };
    }
    return undefined;
  }

  async incomingCalls(item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]> {
    if (this.disposed) {
      throw new Error("TypeScript language service is disposed");
    }
    if (!this.supportsCallHierarchy()) {
      throw new Error("TypeScript language service does not support call hierarchy");
    }
    const loc = this.locate({
      uri: item.uri,
      line: item.selectionRange.start.line,
      character: item.selectionRange.start.character,
    });
    if (!loc) {
      throw new Error(`cannot locate call-hierarchy item in ${item.uri}`);
    }
    const rawCalls = this.service.provideCallHierarchyIncomingCalls(loc.file, loc.offset) ?? [];
    const out: CallHierarchyIncomingCall[] = [];
    for (const call of rawCalls) {
      const from = this.toCallHierarchyItem(call.from);
      if (from === undefined) {
        continue;
      }
      const fromFile = canonicalFsPath(call.from.file);
      const fromText = this.fileText(fromFile);
      const fromRanges: LspRange[] = [];
      if (fromText !== undefined) {
        for (const span of call.fromSpans ?? []) {
          fromRanges.push({
            start: positionAt(fromText, span.start),
            end: positionAt(fromText, span.start + span.length),
          });
        }
      }
      out.push({ from, fromRanges });
    }
    // TypeScript's `provideCallHierarchyIncomingCalls` returns `[]` on ambient
    // `.d.ts` `declare const fn: (...) => ...` arrow exports; supplement via
    // `findReferences` accepting ONLY genuine call sites (never imports/types).
    if (loc.file.endsWith(".d.ts") && out.length === 0) {
      this.appendDtsReferenceCallers(loc.file, loc.offset, out);
    }
    // TypeScript's FindAllReferences omits cross-file CommonJS `require(...)`
    // callers for `module.exports` exports; supplement via the TypeChecker on
    // JS CommonJS modules so plain JS projects stay accurate.
    if (/\.[cm]?jsx?$/i.test(loc.file)) {
      this.appendCommonJsIncomingCalls(loc.file, loc.offset, out);
    }
    return out;
  }

  /** Return the enclosing call/new/tagged-template node ONLY when `ident` is
   *  the actual callee (directly `fn(...)` or via property access `ns.fn(...)`),
   *  rejecting imports, exports, type queries, and argument references. */
  private findCalleeCallNode(
    ident: tsTypes.Identifier,
  ): tsTypes.CallExpression | tsTypes.NewExpression | tsTypes.TaggedTemplateExpression | undefined {
    let expr: tsTypes.Node = ident;
    if (expr.parent !== undefined && this.ts.isPropertyAccessExpression(expr.parent) && expr.parent.name === expr) {
      expr = expr.parent;
    }
    while (expr.parent !== undefined && this.ts.isParenthesizedExpression(expr.parent)) {
      expr = expr.parent;
    }
    const parent = expr.parent;
    if (parent === undefined) {
      return undefined;
    }
    if ((this.ts.isCallExpression(parent) || this.ts.isNewExpression(parent)) && parent.expression === expr) {
      return parent;
    }
    if (this.ts.isTaggedTemplateExpression(parent) && parent.tag === expr) {
      return parent;
    }
    return undefined;
  }

  private appendDtsReferenceCallers(
    dtsFile: string,
    dtsOffset: number,
    out: CallHierarchyIncomingCall[],
  ): void {
    const program = this.service.getProgram();
    if (program === undefined) {
      return;
    }
    const refGroups = this.service.findReferences(dtsFile, dtsOffset);
    if (refGroups === undefined || refGroups.length === 0) {
      return;
    }
    const existingSites = new Set<string>();
    for (const call of out) {
      for (const r of call.fromRanges) {
        existingSites.add(`${call.from.uri}\u0000${r.start.line}\u0000${r.start.character}`);
      }
    }
    const grouped = new Map<string, { from: CallHierarchyItem; fromRanges: LspRange[] }>();
    const nodeModulesSeg = `${path.sep}node_modules${path.sep}`;

    for (const group of refGroups) {
      for (const entry of group.references) {
        if (entry.isDefinition) {
          continue;
        }
        const refFile = canonicalFsPath(entry.fileName);
        if (refFile.includes(nodeModulesSeg)) {
          continue;
        }
        const refSf = program.getSourceFile(refFile);
        if (refSf === undefined || refSf.isDeclarationFile) {
          continue;
        }
        const ident = this.findIdentifierAtOffset(refSf, entry.textSpan.start);
        if (ident === undefined) {
          continue;
        }
        const callNode = this.findCalleeCallNode(ident);
        if (callNode === undefined) {
          continue;
        }
        const refUri = pathToFileURL(refFile).href;
        const refText = this.fileText(refFile) ?? refSf.text;
        const siteStart = positionAt(refText, ident.getStart(refSf));
        const siteKey = `${refUri}\u0000${siteStart.line}\u0000${siteStart.character}`;
        if (existingSites.has(siteKey)) {
          continue;
        }
        existingSites.add(siteKey);
        const fromItem = this.enclosingCallHierarchyItem(refSf, callNode);
        if (fromItem === undefined) {
          continue;
        }
        const groupKey = `${fromItem.uri}\u0000${fromItem.selectionRange.start.line}\u0000${fromItem.selectionRange.start.character}\u0000${fromItem.name}`;
        let bucket = grouped.get(groupKey);
        if (bucket === undefined) {
          bucket = { from: fromItem, fromRanges: [] };
          grouped.set(groupKey, bucket);
        }
        bucket.fromRanges.push({ start: siteStart, end: positionAt(refText, ident.getEnd()) });
      }
    }
    for (const entry of grouped.values()) {
      out.push(entry);
    }
  }

  private appendCommonJsIncomingCalls(
    targetFile: string,
    targetOffset: number,
    out: CallHierarchyIncomingCall[],
  ): void {
    const program = this.service.getProgram();
    if (program === undefined) {
      return;
    }
    const targetSf = program.getSourceFile(targetFile);
    if (targetSf === undefined) {
      return;
    }
    // Only CommonJS modules (`module.exports` / `exports.*`) need this supplement;
    // ESM exports are already handled natively by `provideCallHierarchyIncomingCalls`.
    const cjsIndicator = (targetSf as unknown as { commonJsModuleIndicator?: unknown }).commonJsModuleIndicator;
    if (cjsIndicator === undefined) {
      return;
    }
    const checker = program.getTypeChecker();
    const targetIdent = this.findIdentifierAtOffset(targetSf, targetOffset);
    if (targetIdent === undefined) {
      return;
    }
    const targetSym = checker.getSymbolAtLocation(targetIdent);
    if (targetSym === undefined) {
      return;
    }
    const targetIdentStart = targetIdent.getStart(targetSf);
    const resolveFinalSymbol = (sym: tsTypes.Symbol | undefined): tsTypes.Symbol | undefined => {
      let cur = sym;
      const seen = new Set<tsTypes.Symbol>();
      while (cur !== undefined && (cur.flags & this.ts.SymbolFlags.Alias) !== 0 && !seen.has(cur)) {
        seen.add(cur);
        try {
          cur = checker.getAliasedSymbol(cur);
        } catch {
          break;
        }
      }
      return cur;
    };

    const targetSymbols = new Set<tsTypes.Symbol>([targetSym]);
    const finalTargetSym = resolveFinalSymbol(targetSym);
    if (finalTargetSym !== undefined) {
      targetSymbols.add(finalTargetSym);
    }
    const targetDefStarts = new Set<number>([targetIdentStart]);
    // When targeting a named FunctionExpression assigned directly to an export
    // (`exports.helper = function helper(x) {}` or `{ api: function helper() {} }`),
    // include the assigned LHS export symbol so `require(...)` callers match it.
    if (
      targetIdent.parent !== undefined &&
      this.ts.isFunctionExpression(targetIdent.parent) &&
      targetIdent.parent.name === targetIdent
    ) {
      const fnExpr = targetIdent.parent;
      const holder = fnExpr.parent;
      if (holder !== undefined && this.ts.isBinaryExpression(holder) && holder.right === fnExpr) {
        const lhsSym = resolveFinalSymbol(checker.getSymbolAtLocation(holder.left));
        if (lhsSym !== undefined) {
          targetSymbols.add(lhsSym);
        }
        if (this.ts.isPropertyAccessExpression(holder.left)) {
          const lhsNameSym = resolveFinalSymbol(checker.getSymbolAtLocation(holder.left.name));
          if (lhsNameSym !== undefined) {
            targetSymbols.add(lhsNameSym);
          }
          targetDefStarts.add(holder.left.getStart(targetSf));
          targetDefStarts.add(holder.left.name.getStart(targetSf));
        } else if (this.ts.isIdentifier(holder.left)) {
          targetDefStarts.add(holder.left.getStart(targetSf));
        }
      } else if (holder !== undefined && this.ts.isPropertyAssignment(holder) && holder.initializer === fnExpr) {
        const propSym = resolveFinalSymbol(checker.getSymbolAtLocation(holder.name));
        if (propSym !== undefined) {
          targetSymbols.add(propSym);
        }
        targetDefStarts.add(holder.name.getStart(targetSf));
      }
    }

    const exprTargetsTarget = (expr: tsTypes.Expression): boolean => {
      const exprSym = resolveFinalSymbol(checker.getSymbolAtLocation(expr));
      if (exprSym !== undefined && targetSymbols.has(exprSym)) {
        return true;
      }
      if (this.ts.isFunctionExpression(expr) && expr.name !== undefined) {
        const fnSym = resolveFinalSymbol(checker.getSymbolAtLocation(expr.name));
        if (fnSym !== undefined && targetSymbols.has(fnSym)) {
          return true;
        }
      }
      return false;
    };

    const declTargetsTarget = (decl: tsTypes.Node | undefined): boolean => {
      if (decl === undefined || decl.getSourceFile() !== targetSf) {
        return false;
      }
      if (this.ts.isPropertyAssignment(decl)) {
        return exprTargetsTarget(decl.initializer);
      }
      if (this.ts.isShorthandPropertyAssignment(decl)) {
        const valSym = resolveFinalSymbol(checker.getShorthandAssignmentValueSymbol(decl));
        return valSym !== undefined && targetSymbols.has(valSym);
      }
      if (this.ts.isBinaryExpression(decl)) {
        return exprTargetsTarget(decl.right);
      }
      if (
        this.ts.isPropertyAccessExpression(decl) &&
        decl.parent !== undefined &&
        this.ts.isBinaryExpression(decl.parent) &&
        decl.parent.left === decl
      ) {
        return exprTargetsTarget(decl.parent.right);
      }
      return false;
    };

    const existingSites = new Set<string>();
    for (const call of out) {
      for (const r of call.fromRanges) {
        existingSites.add(`${call.from.uri}\u0000${r.start.line}\u0000${r.start.character}`);
      }
    }

    const grouped = new Map<string, { from: CallHierarchyItem; fromRanges: LspRange[] }>();
    const nodeModulesSeg = `${path.sep}node_modules${path.sep}`;

    for (const sf of program.getSourceFiles()) {
      if (sf === targetSf || sf.isDeclarationFile || sf.fileName.includes(nodeModulesSeg)) {
        continue;
      }
      if (!sf.text.includes("require") && !sf.text.includes("import")) {
        continue;
      }
      const sfFile = canonicalFsPath(sf.fileName);
      const sfUri = pathToFileURL(sfFile).href;
      const sfText = this.fileText(sfFile) ?? sf.text;

      const visit = (node: tsTypes.Node): void => {
        if (this.ts.isCallExpression(node) || this.ts.isNewExpression(node)) {
          const expr = node.expression;
          const callee = this.ts.isPropertyAccessExpression(expr) ? expr.name : expr;
          if (this.ts.isIdentifier(callee)) {
            const rawSym = checker.getSymbolAtLocation(callee);
            const resolved = resolveFinalSymbol(rawSym);
            let matches = resolved !== undefined && targetSymbols.has(resolved);
            if (!matches && resolved !== undefined) {
              const decls: tsTypes.Declaration[] = [];
              if (resolved.valueDeclaration !== undefined) {
                decls.push(resolved.valueDeclaration);
              }
              if (resolved.declarations !== undefined) {
                for (const d of resolved.declarations) {
                  if (d !== resolved.valueDeclaration) {
                    decls.push(d);
                  }
                }
              }
              matches = decls.some((d) => declTargetsTarget(d));
            }
            if (
              !matches &&
              rawSym?.valueDeclaration !== undefined &&
              this.ts.isBindingElement(rawSym.valueDeclaration)
            ) {
              const defs = this.service.getDefinitionAtPosition(sf.fileName, callee.getStart(sf));
              matches = Boolean(
                defs?.some((d) => {
                  if (canonicalFsPath(d.fileName) !== targetFile) {
                    return false;
                  }
                  if (targetDefStarts.has(d.textSpan.start)) {
                    return true;
                  }
                  const defIdent = this.findIdentifierAtOffset(targetSf, d.textSpan.start);
                  return (
                    declTargetsTarget(defIdent?.parent) ||
                    declTargetsTarget(defIdent?.parent?.parent)
                  );
                }),
              );
            }
            if (matches) {
              const callStart = callee.getStart(sf);
              const callEnd = callee.getEnd();
              const siteStart = positionAt(sfText, callStart);
              const siteKey = `${sfUri}\u0000${siteStart.line}\u0000${siteStart.character}`;
              if (!existingSites.has(siteKey)) {
                existingSites.add(siteKey);
                const fromItem = this.enclosingCallHierarchyItem(sf, node);
                if (fromItem !== undefined) {
                  const groupKey = `${fromItem.uri}\u0000${fromItem.selectionRange.start.line}\u0000${fromItem.selectionRange.start.character}\u0000${fromItem.name}`;
                  let bucket = grouped.get(groupKey);
                  if (bucket === undefined) {
                    bucket = { from: fromItem, fromRanges: [] };
                    grouped.set(groupKey, bucket);
                  }
                  bucket.fromRanges.push({ start: siteStart, end: positionAt(sfText, callEnd) });
                }
              }
            }
          }
        }
        this.ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    for (const entry of grouped.values()) {
      out.push(entry);
    }
  }

  private findIdentifierAtOffset(sf: tsTypes.SourceFile, offset: number): tsTypes.Identifier | undefined {
    let found: tsTypes.Identifier | undefined;
    const visit = (node: tsTypes.Node): void => {
      if (found !== undefined) {
        return;
      }
      if (offset < node.getFullStart() || offset > node.getEnd()) {
        return;
      }
      if (this.ts.isIdentifier(node) && offset >= node.getStart(sf) && offset <= node.getEnd()) {
        found = node;
        return;
      }
      this.ts.forEachChild(node, visit);
    };
    visit(sf);
    return found;
  }

  private enclosingCallHierarchyItem(sf: tsTypes.SourceFile, node: tsTypes.Node): CallHierarchyItem | undefined {
    const sfFile = canonicalFsPath(sf.fileName);
    const sfUri = pathToFileURL(sfFile).href;
    const sfText = this.fileText(sfFile) ?? sf.text;
    let cur: tsTypes.Node | undefined = node.parent;
    while (cur !== undefined && !this.ts.isSourceFile(cur)) {
      if (
        this.ts.isFunctionDeclaration(cur) ||
        this.ts.isMethodDeclaration(cur) ||
        this.ts.isFunctionExpression(cur) ||
        this.ts.isArrowFunction(cur) ||
        this.ts.isGetAccessorDeclaration(cur) ||
        this.ts.isSetAccessorDeclaration(cur) ||
        this.ts.isConstructorDeclaration(cur)
      ) {
        const named = (cur as { name?: tsTypes.PropertyName }).name;
        const probeOffsets: number[] = [];
        let synthBinding: { nameNode: tsTypes.MemberName; spanNode: tsTypes.Node } | undefined;
        if (named !== undefined) {
          probeOffsets.push(named.getStart(sf));
        } else {
          const parent: tsTypes.Node | undefined = cur.parent;
          if (parent !== undefined) {
            if (this.ts.isVariableDeclaration(parent) && this.ts.isIdentifier(parent.name)) {
              probeOffsets.push(parent.name.getStart(sf));
            } else if (this.ts.isPropertyAssignment(parent) || this.ts.isPropertyDeclaration(parent)) {
              probeOffsets.push(parent.name.getStart(sf));
              if (this.ts.isIdentifier(parent.name)) {
                synthBinding = { nameNode: parent.name, spanNode: parent };
              }
            } else if (
              this.ts.isBinaryExpression(parent) &&
              parent.operatorToken.kind === this.ts.SyntaxKind.EqualsToken &&
              parent.right === cur
            ) {
              if (this.ts.isPropertyAccessExpression(parent.left)) {
                probeOffsets.push(parent.left.name.getStart(sf));
                synthBinding = { nameNode: parent.left.name, spanNode: parent };
              } else if (this.ts.isIdentifier(parent.left)) {
                probeOffsets.push(parent.left.getStart(sf));
              }
            }
          }
          probeOffsets.push(cur.getStart(sf));
        }
        for (const pos of probeOffsets) {
          const raw = this.service.prepareCallHierarchy(sf.fileName, pos);
          const first = Array.isArray(raw) ? raw[0] : raw;
          if (first !== undefined) {
            const mapped = this.toCallHierarchyItem(first);
            if (mapped !== undefined) {
              return mapped;
            }
          }
        }
        if (synthBinding !== undefined) {
          const { nameNode, spanNode } = synthBinding;
          return {
            name: nameNode.text,
            kind: 12,
            uri: sfUri,
            range: {
              start: positionAt(sfText, spanNode.getStart(sf)),
              end: positionAt(sfText, spanNode.getEnd()),
            },
            selectionRange: {
              start: positionAt(sfText, nameNode.getStart(sf)),
              end: positionAt(sfText, nameNode.getEnd()),
            },
          };
        }
      }
      cur = cur.parent;
    }
    const raw = this.service.prepareCallHierarchy(sf.fileName, 0);
    const first = Array.isArray(raw) ? raw[0] : raw;
    if (first !== undefined) {
      const mapped = this.toCallHierarchyItem(first);
      if (mapped !== undefined) {
        return mapped;
      }
    }
    return {
      name: path.basename(sfFile),
      kind: 2,
      uri: sfUri,
      range: { start: { line: 0, character: 0 }, end: positionAt(sfText, sfText.length) },
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    };
  }

  private toCallHierarchyItem(item: tsTypes.CallHierarchyItem): CallHierarchyItem | undefined {
    const file = canonicalFsPath(item.file);
    const text = this.fileText(file);
    if (text === undefined) {
      return undefined;
    }
    const range: LspRange = {
      start: positionAt(text, item.span.start),
      end: positionAt(text, item.span.start + item.span.length),
    };
    const selectionRange: LspRange = {
      start: positionAt(text, item.selectionSpan.start),
      end: positionAt(text, item.selectionSpan.start + item.selectionSpan.length),
    };
    return {
      name: item.name,
      kind: TS_LSP_SYMBOL_KIND[item.kind] ?? 12,
      ...(typeof item.containerName === "string" && item.containerName.length > 0
        ? { detail: item.containerName }
        : {}),
      uri: pathToFileURL(file).href,
      range,
      selectionRange,
    };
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
