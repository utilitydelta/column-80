/**
 * Headless `c80 refs` core orchestration: resolves any symbol or member target
 * (struct fields, enum variants, constants, types, and callables) inside a
 * file, anchors the cursor directly on the declaration identifier token, queries
 * workspace references through `SurfaceExtractor.references`, enforces
 * workspace-only filtering, production-first sorting, verbatim disk-indented
 * context windows, shell-safe token budgeting, and strict `provenZero` honesty.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import type { DefinitionLocation, ReferenceLocation, ReferenceQuery, SourceCursor } from "../core/extraction";
import {
  anchorIdentifierColumn,
  parseCSharpDocSymbolName,
  resolveAnySymbolTarget,
  splitQualifiedCallableSpec,
  type AmbiguousCandidate,
  type CallableSpec,
  type DocumentSymbolCapable,
  type OutlineSymbolKind,
} from "./addressing";
import {
  formatRustTraitImplUnverifiedReason,
  isInsideWorkspace,
  isTestReferenceSite,
  isWorkspaceOwnedFile,
  type LineSpan0,
  type UsageWindowEntry,
} from "./callersCore";
import { canonicalRoot } from "./paths";
import { csharpRestoreHealthFor, type CSharpRestoreHealth } from "./roslynDiscovery";
import {
  checkRustFileCargoMembership,
  discoverCargoOptionalFeatures,
  extractCandidateFeatureNames,
  formatInactiveCfgCandidatesLines,
  isSiteInDefiniteInactiveRustCfg,
  scanInactiveRustFeatureCandidates,
  type CargoOptionalFeatures,
  type InactiveCfgCandidate,
  type RustInactiveCfgSpan,
} from "./rustFeatures";
import { resolveRustPublicReexportHop, type RustReexportOrigin } from "./rustReexports";
import {
  collectVerbatimWindows,
  MAX_CONTEXT_LINES,
  MIN_CONTEXT_LINES,
  splitNormalizedLines,
} from "./verbatimWindows";

export type { InactiveCfgCandidate };

export const DEFAULT_REFS_BUDGET = 2_000;
export const REFS_SHELL_SAFE_BYTES = 9_500;
export const DEFAULT_REFS_MAX = 25;
export const DEFAULT_REFS_CONTEXT = 1;

export interface RefEntry {
  file: string;
  /** 1-based line number of the reference site. */
  line: number;
  /** 1-based column number of the reference site. */
  column: number;
  /** True when the reference site belongs to a test file, test module, or test function. */
  isTest: boolean;
  /** Trimmed source line at the reference site, when readable from disk. */
  snippet?: string;
}

export interface RefsResult {
  symbol: string;
  kind: OutlineSymbolKind;
  file: string;
  /** 1-based declaration line of the target symbol. */
  line: number;
  languageId: string;
  /** Emitted workspace references, sorted production-first then file/line/column ascending. */
  refs: RefEntry[];
  /** Verbatim disk-indented context windows covering the emitted `refs`. */
  windows: UsageWindowEntry[];
  /** Verbatim disk-indented window around the target symbol's own declaration line
   *  (omitted when `--no-def` is passed or disk line is unreadable). Never counted
   *  in `refs[]`, `totalWorkspaceRefs`, `shownRefs`, or `provenZero`. */
  definitionWindow?: UsageWindowEntry;
  /** Total workspace-owned references after declaration exclusion and optional `--no-tests`. */
  totalWorkspaceRefs: number;
  /** Number of emitted workspace references (`refs.length`). */
  shownRefs: number;
  /** True when references or windows were dropped by `--max-refs` or `--budget`. */
  truncated: boolean;
  /** Count of excluded out-of-workspace, dependency, or unmappable references. */
  externalCount: number;
  /** Count of test references excluded when `--no-tests` was passed (omitted when 0 or not passed). */
  filteredTestCount?: number;
  /** Rust reference candidates found inside inactive `#[cfg(feature = "...")]` spans. */
  inactiveCfgCandidates?: InactiveCfgCandidate[];
  /** True ONLY when `references()` succeeded cleanly with 0 workspace refs, 0 failed LSP
   *  requests, `truncated === false`, zero `--no-tests` exclusions, and non-C# Roslyn. */
  provenZero: boolean;
  /** Populated whenever `provenZero` is false on an empty result, or when any LSP failure occurred. */
  unverifiedReason?: string;
  /** Populated ONLY when a Rust symbol was resolved through a barrel `pub use` re-export. */
  reexportedFrom?: RustReexportOrigin;
}

export interface RefsParams {
  file: string;
  languageId: string;
  projectRoot: string;
  workspaceRoot: string;
  target: CallableSpec;
  /** When true, exclude test references before slicing to `maxRefs` and `budget`. */
  noTests?: boolean;
  /** When true, omit the target symbol's own `definitionWindow`. */
  noDef?: boolean;
  /** Verbatim context lines above and below each reference site (`0..20`, default `1`). */
  context?: number;
  /** Maximum reference sites to emit (`>= 1`, default `25`). */
  maxRefs?: number;
  /** Token budget (`>= 0`, `0` = unlimited, default `2000`). */
  budget?: number;
  /** Optional pre-computed C# NuGet restore health. */
  restoreHealth?: CSharpRestoreHealth;
  /** Optional hook to open/sync a resolved sibling target file before querying LSP. */
  ensureOpen?: (filePath: string) => Promise<void>;
}

export type RefsOutcomeData =
  | { status: "ok"; result: RefsResult }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

export interface RefsExtractor extends DocumentSymbolCapable {
  references?(cursor: SourceCursor, query?: ReferenceQuery): Promise<ReferenceLocation[]>;
  definition?(cursor: SourceCursor): Promise<DefinitionLocation | undefined>;
  isAlive?(): boolean;
  verifyRustLinked?: (cursor: SourceCursor) => Promise<boolean>;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalFileForUri(uri: string): string | undefined {
  if (!uri.startsWith("file:")) {
    return undefined;
  }
  try {
    return canonicalRoot(fileURLToPath(uri));
  } catch {
    return undefined;
  }
}

function readDiskLines(
  filePath: string,
  cache: Map<string, readonly string[] | undefined>,
): readonly string[] | undefined {
  if (cache.has(filePath)) {
    return cache.get(filePath);
  }
  try {
    const lines = splitNormalizedLines(fs.readFileSync(filePath, "utf8"));
    cache.set(filePath, lines);
    return lines;
  } catch {
    cache.set(filePath, undefined);
    return undefined;
  }
}

function displayRelPath(absPath: string, workspaceRoot: string): string {
  const realFile = canonicalRoot(absPath);
  if (isInsideWorkspace(realFile, workspaceRoot)) {
    const rel = path.relative(workspaceRoot, realFile);
    if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return realFile;
}

function leafSymbolName(symbol: string, languageId: string): string {
  const { name } = splitQualifiedCallableSpec(symbol);
  if (languageId === "csharp") {
    return parseCSharpDocSymbolName(name).bareName;
  }
  return name;
}

function normalizedBareName(name: string, languageId: string): string {
  if (languageId === "rust" && name.startsWith("r#") && name.length > 2) {
    return name.slice(2);
  }
  if (languageId === "csharp" && name.startsWith("@") && name.length > 1) {
    return name.slice(1);
  }
  return name;
}

function wordTokenAt(line: string, col: number): string {
  if (col < 0 || col >= line.length) {
    return "";
  }
  if (!/[A-Za-z0-9_$]/.test(line[col])) {
    return "";
  }
  let start = col;
  let end = col;
  while (start > 0 && /[A-Za-z0-9_$]/.test(line[start - 1])) {
    start -= 1;
  }
  while (end < line.length && /[A-Za-z0-9_$]/.test(line[end])) {
    end += 1;
  }
  return line.slice(start, end);
}

/** Verify `cursor` lands directly inside the target identifier token on its
 *  declaration line (never column 0 whitespace, `pub(super)`, `public`, or
 *  raw-identifier `r#` / `@` sigils), re-anchoring via disk-line token matching
 *  whenever needed. */
export function ensureRefsIdentifierCursor(
  cursor: SourceCursor,
  symbol: string,
  lines: readonly string[] | undefined,
  languageId: string,
): SourceCursor {
  if (lines === undefined || cursor.line < 0 || cursor.line >= lines.length) {
    return cursor;
  }
  const line = lines[cursor.line];
  const bare = normalizedBareName(leafSymbolName(symbol, languageId), languageId);
  if (bare.length === 0) {
    return cursor;
  }

  let char = cursor.character;
  if (languageId === "rust" && line.slice(char, char + 2) === "r#" && char + 2 < line.length) {
    char += 2;
  } else if (languageId === "csharp" && line[char] === "@" && char + 1 < line.length) {
    char += 1;
  }

  if (wordTokenAt(line, char) === bare) {
    return { uri: cursor.uri, line: cursor.line, character: char };
  }

  const anchored = anchorIdentifierColumn(line, bare, languageId);
  if (anchored !== undefined) {
    return { uri: cursor.uri, line: cursor.line, character: anchored };
  }
  return { uri: cursor.uri, line: cursor.line, character: char };
}

/** Reserve space for the text-mode header and summary lines so `--budget`
 *  bounds the full rendered `c80 refs` output strictly within `budget * 4`
 *  UTF-8 bytes (keeping default `--budget 2000` well below the 10,240-byte cap). */
function estimateRefsHeaderOverheadBytes(
  symbol: string,
  kind: OutlineSymbolKind,
  languageId: string,
  file: string,
  defLine: number,
  workspaceRoot: string,
  reexportedFrom?: RustReexportOrigin,
): number {
  const reexportSuffix =
    reexportedFrom !== undefined
      ? ` (re-exported from ${displayRelPath(reexportedFrom.file, workspaceRoot)}:${reexportedFrom.line})`
      : "";
  const headerLine = `${symbol} (${kind}, ${languageId}) in ${displayRelPath(file, workspaceRoot)}:${defLine}${reexportSuffix}\n`;
  const summaryMarginBytes = 128;
  return Buffer.byteLength(headerLine, "utf8") + summaryMarginBytes;
}

async function resolveRefsViaRustReexport(
  extractor: RefsExtractor,
  params: RefsParams,
  file: string,
  symbolSpec: string,
  hopDepth: number,
  visitedReexports: Set<string>,
  entryOrigin?: RustReexportOrigin,
): Promise<RefsOutcomeData | undefined> {
  let rawText: string | undefined;
  try {
    rawText = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const reexportHop = await resolveRustPublicReexportHop<RefsResult>({
    barrelFile: file,
    displayFile: params.file,
    rawText,
    symbolSpec,
    hopDepth,
    visited: visitedReexports,
    entryOrigin,
    extractor,
    ensureOpenFile: params.ensureOpen,
    resolveInFile: async (targetFile, target, nextHopDepth, visited, origin) => {
      const inner = await refsWithExtractor(
        extractor,
        { ...params, file: targetFile, target },
        {
          hopDepth: nextHopDepth,
          visited,
          entryOrigin: origin,
          fromReexportLineFallback: target.kind === "line",
        },
      );
      if (inner.status === "ok") {
        return {
          status: "ok",
          value: inner.result,
          symbol: inner.result.symbol,
          isImport: inner.result.kind === "import" || inner.result.kind === "reexport",
          coversDefLine: (defFile, defLine1) => inner.result.file !== defFile || inner.result.line === defLine1,
        };
      }
      return inner;
    },
  });
  if (reexportHop.status === "ambiguous") {
    return {
      status: "ambiguous",
      candidates: reexportHop.candidates,
      message: reexportHop.message,
    };
  }
  if (reexportHop.status === "ok") {
    return {
      status: "ok",
      result: { ...reexportHop.value, reexportedFrom: reexportHop.origin },
    };
  }
  return undefined;
}

/** Execute the full `c80 refs` pipeline against a ready extractor. Callers in
 *  `c80d` must hold the per-extractor shared RW-lock across this call so
 *  `diskSync` cannot mutate overlays mid-query. */
export async function refsWithExtractor(
  extractor: RefsExtractor,
  params: RefsParams,
  reexportState?: {
    hopDepth: number;
    visited: Set<string>;
    entryOrigin?: RustReexportOrigin;
    fromReexportLineFallback?: boolean;
  },
): Promise<RefsOutcomeData> {
  const entryOrigin = reexportState?.entryOrigin;
  const fromReexportLineFallback = reexportState?.fromReexportLineFallback === true;
  const file = canonicalRoot(params.file);
  const workspaceRoot = canonicalRoot(params.workspaceRoot);
  const maxRefs =
    params.maxRefs !== undefined && Number.isInteger(params.maxRefs) && params.maxRefs >= 1
      ? params.maxRefs
      : DEFAULT_REFS_MAX;
  const context =
    params.context !== undefined &&
    Number.isInteger(params.context) &&
    params.context >= MIN_CONTEXT_LINES &&
    params.context <= MAX_CONTEXT_LINES
      ? params.context
      : DEFAULT_REFS_CONTEXT;
  const budget =
    params.budget !== undefined && Number.isInteger(params.budget) && params.budget >= 0
      ? params.budget
      : DEFAULT_REFS_BUDGET;

  const resolved = await resolveAnySymbolTarget(extractor, file, params.target, "lsp", params.languageId, {
    includeQualifiedLabels: true,
    keepFieldCollisionsAmbiguous: true,
    allowLineFallback: !fromReexportLineFallback,
    allowRustImplBlocks: false,
    noTests: params.noTests === true,
    workspaceRoot,
  });
  if (resolved.status !== "ok") {
    if (resolved.status === "not-found" && params.languageId === "rust" && params.target.kind === "symbol") {
      const hopped = await resolveRefsViaRustReexport(
        extractor,
        params,
        file,
        params.target.symbolSpec,
        reexportState?.hopDepth ?? 0,
        reexportState?.visited ?? new Set<string>(),
        entryOrigin,
      );
      if (hopped !== undefined) {
        return hopped;
      }
    }
    return resolved;
  }
  if (resolved.target.kind === "impl") {
    return {
      status: "not-found",
      message: `Rust impl-block '${resolved.target.symbol}' is not a referenceable symbol; use c80 body for impl blocks or c80 refs on a type/method`,
    };
  }

  const target = resolved.target;
  const lineCache = new Map<string, readonly string[] | undefined>();
  const targetLines = readDiskLines(file, lineCache);
  const cursor = ensureRefsIdentifierCursor(target.cursor, target.symbol, targetLines, params.languageId);
  const defLine0 = target.defLine - 1;

  let rawRefs: ReferenceLocation[] = [];
  let refError: string | undefined;

  if (typeof extractor.references !== "function") {
    refError = "language server extractor does not implement references()";
  } else if (typeof extractor.isAlive === "function" && !extractor.isAlive()) {
    refError = "language server is not running";
  } else {
    try {
      const reply: unknown = await extractor.references(cursor, { includeDeclaration: false });
      if (!Array.isArray(reply)) {
        refError = `textDocument/references returned non-array reply (${reply === null ? "null" : typeof reply})`;
      } else {
        rawRefs = reply as ReferenceLocation[];
      }
      if (typeof extractor.isAlive === "function" && !extractor.isAlive()) {
        refError =
          refError !== undefined
            ? `${refError}; language server exited or became unhealthy during textDocument/references`
            : "language server exited or became unhealthy during textDocument/references";
      }
    } catch (err) {
      refError = `textDocument/references failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const allWorkspace: RefEntry[] = [];
  const seenWorkspace = new Set<string>();
  const seenExternal = new Set<string>();
  const seenUnmapped = new Set<string>();
  const rustCfgTestCache = new Map<string, LineSpan0[]>();
  const csharpTestSpanCache = new Map<string, LineSpan0[]>();
  const rustCargoFeatures: CargoOptionalFeatures | undefined =
    params.languageId === "rust" ? discoverCargoOptionalFeatures(workspaceRoot, params.projectRoot) : undefined;
  const rustInactiveSpanCache = new Map<string, RustInactiveCfgSpan[]>();
  let externalCount = 0;
  let unmappedCount = 0;

  for (const ref of rawRefs) {
    if (
      ref === null ||
      typeof ref !== "object" ||
      typeof ref.uri !== "string" ||
      !Number.isInteger(ref.line) ||
      ref.line < 0 ||
      !Number.isInteger(ref.character) ||
      ref.character < 0
    ) {
      continue;
    }
    const refPath = canonicalFileForUri(ref.uri);
    if (refPath === undefined) {
      const unmappedKey = `${ref.uri}\u0000${ref.line}\u0000${ref.character}`;
      if (!seenUnmapped.has(unmappedKey)) {
        seenUnmapped.add(unmappedKey);
        unmappedCount += 1;
        externalCount += 1;
      }
      continue;
    }
    // Explicitly exclude the declaration's own `(file, defLine)` site so it is
    // never double-counted even when an LSP ignores `includeDeclaration: false`.
    if (refPath === file && ref.line === defLine0) {
      continue;
    }
    if (!isWorkspaceOwnedFile(refPath, workspaceRoot)) {
      const extKey = `${refPath}\u0000${ref.line}\u0000${ref.character}`;
      if (!seenExternal.has(extKey)) {
        seenExternal.add(extKey);
        externalCount += 1;
      }
      continue;
    }

    const wsKey = `${refPath}\u0000${ref.line}\u0000${ref.character}`;
    if (seenWorkspace.has(wsKey)) {
      continue;
    }
    seenWorkspace.add(wsKey);

    const diskLines = readDiskLines(refPath, lineCache);
    // Rust-analyzer sometimes emits syntactic references for type aliases inside
    // disabled `#[cfg(feature = "...")]` bodies that `cargo check` does not compile;
    // route definitely-inactive sites to `inactiveCfgCandidates` so they carry
    // their `[featureExpr]` guard and are never double-reported.
    if (
      rustCargoFeatures !== undefined &&
      isSiteInDefiniteInactiveRustCfg({
        filePath: refPath,
        lines: diskLines,
        line0: ref.line,
        char0: ref.character,
        cargoFeatures: rustCargoFeatures,
        spanCache: rustInactiveSpanCache,
      })
    ) {
      continue;
    }
    const isTest = isTestReferenceSite({
      languageId: params.languageId,
      filePath: refPath,
      workspaceRoot,
      inWorkspace: true,
      lines: diskLines,
      line0: ref.line,
      rustCfgTestCache,
      csharpTestSpanCache,
    });
    const rawLine = diskLines !== undefined && ref.line < diskLines.length ? diskLines[ref.line] : undefined;
    const snippet = rawLine !== undefined ? rawLine.trim() : undefined;

    allWorkspace.push({
      file: refPath,
      line: ref.line + 1,
      column: ref.character + 1,
      isTest,
      ...(snippet !== undefined ? { snippet } : {}),
    });
  }

  // Deterministic production-first ordering: prod (`isTest: false`) strictly ahead
  // of test (`isTest: true`), then canonical file path (code-unit asc), 1-based
  // line asc, 1-based column asc.
  allWorkspace.sort(
    (a, b) =>
      Number(a.isTest) - Number(b.isTest) ||
      compareCodeUnit(a.file, b.file) ||
      a.line - b.line ||
      a.column - b.column,
  );

  let filteredTestCount = 0;
  let population = allWorkspace;
  if (params.noTests === true) {
    const nonTests = allWorkspace.filter((entry) => !entry.isTest);
    filteredTestCount = allWorkspace.length - nonTests.length;
    population = nonTests;
  }

  const totalWorkspaceRefs = population.length;
  const capped = population.slice(0, maxRefs);
  const hitMaxRefs = population.length > maxRefs;

  const readWorkspaceLines = (candidate: string): readonly string[] | undefined => {
    const canon = canonicalRoot(candidate);
    if (!isWorkspaceOwnedFile(canon, workspaceRoot)) {
      return undefined;
    }
    return readDiskLines(canon, lineCache);
  };

  let refs: RefEntry[] = [];
  let windows: UsageWindowEntry[] = [];
  let windowsTruncated = false;

  const headerOverhead =
    budget > 0
      ? estimateRefsHeaderOverheadBytes(
          target.symbol,
          target.kind,
          params.languageId,
          file,
          target.defLine,
          workspaceRoot,
          entryOrigin,
        )
      : 0;

  let definitionWindow: UsageWindowEntry | undefined;
  let defOverheadBytes = 0;
  if (params.noDef !== true && targetLines !== undefined && defLine0 >= 0 && defLine0 < targetLines.length) {
    const readDefLines = (candidate: string): readonly string[] | undefined =>
      canonicalRoot(candidate) === file ? targetLines : readWorkspaceLines(candidate);
    const defMaxBytes = budget > 0 ? Math.max(0, budget * 4 - headerOverhead) : 0;
    const defHeaderChars = (wFile: string, startLine: number, endLine: number): number =>
      Buffer.byteLength(`--- definition (${displayRelPath(wFile, workspaceRoot)}:${startLine}-${endLine}) ---\n`, "utf8");
    const collectDef = (ctxLines: number) =>
      collectVerbatimWindows([{ file, line: defLine0 }], {
        linesBefore: ctxLines,
        linesAfter: ctxLines,
        maxWindows: 1,
        maxChars: defMaxBytes,
        measureBytes: budget > 0,
        stopOnBudgetOverflow: budget > 0,
        windowHeaderChars: defHeaderChars,
        readLines: readDefLines,
      });
    if (budget === 0 || defMaxBytes > 0) {
      let defCollected = collectDef(context);
      if (defCollected.windows.length === 0 && context > 0 && budget > 0) {
        defCollected = collectDef(0);
      }
      if (defCollected.windows.length > 0) {
        const w = defCollected.windows[0];
        definitionWindow = {
          file: w.file,
          startLine: w.startLine,
          endLine: w.endLine,
          text: w.text,
        };
        if (budget > 0) {
          defOverheadBytes = Buffer.byteLength(
            `--- definition (${displayRelPath(w.file, workspaceRoot)}:${w.startLine}-${w.endLine}) ---\n${w.text}\n`,
            "utf8",
          );
        }
      }
    }
  }

  if (capped.length > 0) {
    const maxWindowBytes = budget > 0 ? budget * 4 - headerOverhead - defOverheadBytes : 0;

    if (budget > 0 && maxWindowBytes <= 0) {
      windowsTruncated = true;
    } else {
      const admitted = new Set<number>();
      const collected = collectVerbatimWindows(
        capped.map((entry) => ({ file: entry.file, line: entry.line - 1 })),
        {
          linesBefore: context,
          linesAfter: context,
          maxWindows: 0,
          maxChars: maxWindowBytes,
          exclude: { file, line: defLine0 },
          measureBytes: budget > 0,
          stopOnBudgetOverflow: budget > 0,
          windowHeaderChars: (wFile, startLine, endLine) =>
            Buffer.byteLength(`${displayRelPath(wFile, workspaceRoot)}:${startLine}-${endLine}\n`, "utf8"),
          onSiteAdmitted: (idx) => {
            admitted.add(idx);
          },
          readLines: readWorkspaceLines,
        },
      );
      windowsTruncated = collected.truncated;
      refs = capped.filter((_, idx) => admitted.has(idx));
      for (const w of collected.windows) {
        if (!isWorkspaceOwnedFile(w.file, workspaceRoot)) {
          continue;
        }
        windows.push({
          file: w.file,
          startLine: w.startLine,
          endLine: w.endLine,
          text: w.text,
        });
      }
    }
  }

  const shownRefs = refs.length;
  const activeTruncated = hitMaxRefs || windowsTruncated || shownRefs < totalWorkspaceRefs;
  let truncated = activeTruncated;

  const activeSiteKeys = new Set<string>();
  for (const entry of allWorkspace) {
    activeSiteKeys.add(`${entry.file}\u0000${entry.line}`);
  }

  let provenZero = false;
  let unverifiedReason: string | undefined;
  const unmappedNote =
    unmappedCount > 0
      ? `language server reported ${unmappedCount} reference(s) with unmappable non-file URIs`
      : undefined;

  if (refError !== undefined) {
    unverifiedReason = unmappedNote !== undefined ? `${refError}; ${unmappedNote}` : refError;
  } else if (truncated) {
    const reasons: string[] = [];
    if (shownRefs === 0 && totalWorkspaceRefs > 0) {
      reasons.push("references were truncated by --budget bound");
    }
    if (unmappedNote !== undefined) {
      reasons.push(unmappedNote);
    }
    if (reasons.length > 0) {
      unverifiedReason = reasons.join("; ");
    }
  } else if (unmappedNote !== undefined) {
    unverifiedReason = unmappedNote;
  } else if (params.noTests === true && filteredTestCount > 0 && totalWorkspaceRefs === 0) {
    unverifiedReason = `0 production refs (${filteredTestCount} test ref(s) excluded by --no-tests)`;
  } else if (totalWorkspaceRefs === 0) {
    if (params.languageId === "csharp") {
      const health = params.restoreHealth ?? csharpRestoreHealthFor(params.projectRoot, file);
      if (!health.restored) {
        const names = health.unrestoredProjects.map((p) => path.basename(p)).join(", ");
        unverifiedReason =
          health.warning ?? `roslyn-unrestored-project: ${names} missing obj/project.assets.json`;
      } else {
        unverifiedReason =
          "roslyn-unverified-warm: Roslyn workspace references do not prove zero references across dynamic/reflection usage or incomplete solution loads";
      }
    } else {
      provenZero = true;
    }
  }

  const effectiveProjectRoot = canonicalRoot(params.projectRoot || workspaceRoot);
  const rustDetachedFromCargo =
    params.languageId === "rust" && provenZero
      ? checkRustFileCargoMembership(file, effectiveProjectRoot)
      : { attached: true };
  if (!rustDetachedFromCargo.attached) {
    provenZero = false;
    unverifiedReason = `rust-detached-file: ${rustDetachedFromCargo.reason ?? "file is not part of a loaded Cargo crate"}; zero references cannot be proved`;
  }

  const baseUnverifiedReason = unverifiedReason;
  let traitDispatchReason: string | undefined;
  let inactiveCfgCandidates: InactiveCfgCandidate[] | undefined;
  let inactiveMeta:
    | {
        totalInactive: number;
        allInactiveFeatures: string[];
        targetGuardExpr?: string;
      }
    | undefined;
  if (params.languageId === "rust" && rustDetachedFromCargo.attached) {
    let activeWindowsBytes = 0;
    for (const w of windows) {
      activeWindowsBytes += Buffer.byteLength(
        `${displayRelPath(w.file, workspaceRoot)}:${w.startLine}-${w.endLine}\n${w.text}\n`,
        "utf8",
      );
    }
    const remainingForInactive =
      budget > 0 ? budget * 4 - headerOverhead - defOverheadBytes - activeWindowsBytes : 0;
    const includeInactiveWindows = budget === 0 || remainingForInactive > 0;
    const inactiveMaxBytes =
      budget > 0
        ? remainingForInactive > 0
          ? Math.min(remainingForInactive, Math.max(1024, Math.floor((budget * 4) / 2)))
          : 1
        : 0;
    const inactiveScan = scanInactiveRustFeatureCandidates({
      workspaceRoot,
      projectRoot: params.projectRoot,
      targetFile: file,
      targetDefLine0: defLine0,
      targetSymbol: target.symbol,
      mode: "refs",
      activeSites: activeSiteKeys,
      noTests: params.noTests === true,
      includeWindows: includeInactiveWindows,
      contextLines: context,
      maxWindowBytes: inactiveMaxBytes,
      lineCache,
      cargoFeatures: rustCargoFeatures,
    });
    if (inactiveScan.candidates.length > 0) {
      inactiveCfgCandidates = inactiveScan.candidates;
    }
    if (inactiveScan.truncatedCount > 0) {
      truncated = true;
    }
    const totalInactive = inactiveScan.candidates.length + inactiveScan.truncatedCount;
    const candidateFeatures = extractCandidateFeatureNames(inactiveScan.candidates);
    const allInactiveFeatures = [
      ...new Set([
        ...(inactiveScan.targetInactiveGuard?.features ?? []),
        ...candidateFeatures,
        ...inactiveScan.truncatedFeatures,
        ...inactiveScan.filteredTestFeatures,
      ]),
    ].sort(compareCodeUnit);
    if (totalInactive > 0 || inactiveScan.targetInactiveGuard !== undefined) {
      inactiveMeta = {
        totalInactive,
        allInactiveFeatures,
        ...(inactiveScan.targetInactiveGuard !== undefined
          ? { targetGuardExpr: inactiveScan.targetInactiveGuard.featureExpr }
          : {}),
      };
    }
    const shownLabel =
      inactiveScan.truncatedCount > 0
        ? `${inactiveScan.candidates.length} of ${totalInactive} inactive #[cfg(feature)] candidate(s) (truncated)`
        : `${inactiveScan.candidates.length} inactive #[cfg(feature)] candidate(s)`;

    if (inactiveScan.targetInactiveGuard !== undefined) {
      provenZero = false;
      const guardExpr = inactiveScan.targetInactiveGuard.featureExpr;
      unverifiedReason =
        inactiveScan.candidates.length > 0
          ? `target is gated by inactive #[cfg(${guardExpr})]; found ${shownLabel}`
          : inactiveScan.filteredTestCount > 0
            ? `target is gated by inactive #[cfg(${guardExpr})] (${inactiveScan.filteredTestCount} inactive test candidate(s) excluded by --no-tests)`
            : `target is gated by inactive #[cfg(${guardExpr})] (rust-analyzer indexes default Cargo features only)`;
    } else if (inactiveScan.candidates.length > 0) {
      provenZero = false;
      const featList = allInactiveFeatures.join(", ");
      const candReason =
        totalWorkspaceRefs === 0
          ? `0 active refs, but ${shownLabel}: ${featList}`
          : `${totalWorkspaceRefs} active ref(s), plus ${shownLabel}: ${featList}`;
      unverifiedReason =
        unverifiedReason !== undefined && !unverifiedReason.includes("inactive #[cfg(feature)]")
          ? `${unverifiedReason}; ${candReason}`
          : candReason;
    } else if (params.noTests === true && inactiveScan.filteredTestCount > 0) {
      provenZero = false;
      if (totalWorkspaceRefs === 0) {
        const featList = inactiveScan.filteredTestFeatures.join(", ");
        const testReason = `0 active refs (${inactiveScan.filteredTestCount} inactive #[cfg(feature)] test candidate(s) excluded by --no-tests: ${featList})`;
        unverifiedReason =
          unverifiedReason !== undefined ? `${unverifiedReason}; ${testReason}` : testReason;
      }
    } else if (inactiveScan.skippedFiles > 0 && provenZero) {
      provenZero = false;
      unverifiedReason = `inactive #[cfg(feature)] scan skipped ${inactiveScan.skippedFiles} large or unreadable Rust file(s)`;
    }

    // Verify semantic module linkage BEFORE trait-impl advice and even when
    // lexical inactive-#[cfg(feature)] candidates exist elsewhere in the crate;
    // skip only when the target itself is gated by an inactive #[cfg(...)].
    let rustDetachedByLinkCheck = false;
    if (
      refError === undefined &&
      !activeTruncated &&
      unmappedNote === undefined &&
      totalWorkspaceRefs === 0 &&
      filteredTestCount === 0 &&
      inactiveScan.targetInactiveGuard === undefined &&
      typeof extractor.verifyRustLinked === "function"
    ) {
      let linked = true;
      try {
        linked = await extractor.verifyRustLinked(cursor);
      } catch {
        linked = false;
      }
      if (!linked) {
        rustDetachedByLinkCheck = true;
        provenZero = false;
        truncated = activeTruncated;
        inactiveCfgCandidates = undefined;
        inactiveMeta = undefined;
        unverifiedReason =
          "rust-detached-file: file is not linked into the loaded Cargo crate module graph (rust-analyzer resolved neither definition nor hover); zero references cannot be proved";
      }
    }

    if (!rustDetachedByLinkCheck && totalWorkspaceRefs === 0 && target.enclosingRustTraitImpl !== undefined) {
      provenZero = false;
      traitDispatchReason = formatRustTraitImplUnverifiedReason(
        "refs",
        target.symbol,
        target.enclosingRustTraitImpl,
        file,
        workspaceRoot,
      );
      unverifiedReason =
        unverifiedReason !== undefined ? `${traitDispatchReason}; ${unverifiedReason}` : traitDispatchReason;
    }
  }

  const result: RefsResult = {
    symbol: target.symbol,
    kind: target.kind,
    file,
    line: target.defLine,
    languageId: params.languageId,
    refs,
    windows,
    ...(definitionWindow !== undefined ? { definitionWindow } : {}),
    totalWorkspaceRefs,
    shownRefs,
    truncated,
    externalCount,
    ...(params.noTests === true && filteredTestCount > 0 ? { filteredTestCount } : {}),
    ...(inactiveCfgCandidates !== undefined ? { inactiveCfgCandidates: [...inactiveCfgCandidates] } : {}),
    provenZero,
    ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
    ...(entryOrigin !== undefined ? { reexportedFrom: entryOrigin } : {}),
  };

  // Enforce the exact single-target UTF-8 byte ceiling (`budget * 4`, including
  // the CLI's trailing newline) against `formatRefsResultText` so long
  // `reexportedFrom` paths or `inactiveCfgCandidates` can never overflow.
  if (budget > 0) {
    const maxBytes = budget * 4;
    const measureBytes = (): number => Buffer.byteLength(formatRefsResultText(result, workspaceRoot), "utf8") + 1;
    const syncUnverifiedAfterTrim = (inactiveTrimmed: boolean): void => {
      const shownInactive = result.inactiveCfgCandidates?.length ?? 0;
      const totalInactive = inactiveMeta?.totalInactive ?? 0;
      const hadInactive = totalInactive > 0 || inactiveMeta?.targetGuardExpr !== undefined;
      if (hadInactive || result.truncated) {
        result.provenZero = false;
      }
      if (inactiveMeta !== undefined && (inactiveTrimmed || totalInactive > 0)) {
        const isInactiveTrunc = inactiveTrimmed || shownInactive < totalInactive;
        const featList = inactiveMeta.allInactiveFeatures.join(", ");
        const shownLabel = isInactiveTrunc
          ? `${shownInactive} of ${totalInactive} inactive #[cfg(feature)] candidate(s) (truncated)`
          : `${shownInactive} inactive #[cfg(feature)] candidate(s)`;
        let nextReason: string | undefined;
        if (inactiveMeta.targetGuardExpr !== undefined) {
          if (totalInactive > 0) {
            const guardReason = `target is gated by inactive #[cfg(${inactiveMeta.targetGuardExpr})]; found ${shownLabel}`;
            nextReason = traitDispatchReason !== undefined ? `${traitDispatchReason}; ${guardReason}` : guardReason;
          } else {
            nextReason = result.unverifiedReason;
          }
        } else if (totalInactive > 0) {
          const candReason =
            result.totalWorkspaceRefs === 0
              ? `0 active refs, but ${shownLabel}: ${featList}`
              : `${result.totalWorkspaceRefs} active ref(s), plus ${shownLabel}: ${featList}`;
          const prefixReasons: string[] = [];
          if (traitDispatchReason !== undefined) {
            prefixReasons.push(traitDispatchReason);
          }
          if (baseUnverifiedReason !== undefined && !baseUnverifiedReason.includes("inactive #[cfg(feature)]")) {
            prefixReasons.push(baseUnverifiedReason);
          }
          if (
            result.shownRefs === 0 &&
            result.totalWorkspaceRefs > 0 &&
            !prefixReasons.some((r) => r.includes("references were truncated by --budget bound"))
          ) {
            prefixReasons.push("references were truncated by --budget bound");
          }
          nextReason = prefixReasons.length > 0 ? `${prefixReasons.join("; ")}; ${candReason}` : candReason;
        }
        if (nextReason !== undefined) {
          result.unverifiedReason = nextReason;
        }
      } else if (result.shownRefs === 0 && result.totalWorkspaceRefs > 0) {
        const note = "references were truncated by --budget bound";
        if (result.unverifiedReason === undefined) {
          result.unverifiedReason = note;
        } else if (!result.unverifiedReason.includes(note)) {
          result.unverifiedReason = `${result.unverifiedReason}; ${note}`;
        }
      }
    };

    if (measureBytes() > maxBytes) {
      // 1. Strip `.window` from `inactiveCfgCandidates` entries (tail to head).
      if (result.inactiveCfgCandidates !== undefined) {
        for (let i = result.inactiveCfgCandidates.length - 1; i >= 0 && measureBytes() > maxBytes; i--) {
          if (result.inactiveCfgCandidates[i].window !== undefined) {
            const { window: _droppedWindow, ...rest } = result.inactiveCfgCandidates[i];
            result.inactiveCfgCandidates[i] = rest;
            result.truncated = true;
            result.provenZero = false;
          }
        }
      }

      // 2. Trim trailing `inactiveCfgCandidates` down to at most 1 entry.
      if (result.inactiveCfgCandidates !== undefined) {
        while (result.inactiveCfgCandidates.length > 1 && measureBytes() > maxBytes) {
          result.inactiveCfgCandidates.pop();
          result.truncated = true;
          syncUnverifiedAfterTrim(true);
        }
      }

      // 3. Drop trailing active `windows` (syncing `refs` & `shownRefs`).
      while (result.windows.length > 0 && measureBytes() > maxBytes) {
        result.windows.pop();
        result.refs = result.refs.filter((r) =>
          result.windows.some(
            (w) =>
              (w.file === r.file || canonicalRoot(w.file) === canonicalRoot(r.file)) &&
              r.line >= w.startLine &&
              r.line <= w.endLine,
          ),
        );
        result.shownRefs = result.refs.length;
        result.truncated = true;
        syncUnverifiedAfterTrim(false);
      }

      // 4. Drop the final remaining `inactiveCfgCandidates` entry while keeping
      //    `provenZero: false` and naming all inactive features in `unverifiedReason`.
      if (
        result.inactiveCfgCandidates !== undefined &&
        result.inactiveCfgCandidates.length > 0 &&
        measureBytes() > maxBytes
      ) {
        delete result.inactiveCfgCandidates;
        result.truncated = true;
        syncUnverifiedAfterTrim(true);
      }

      // 5. Extreme tiny budget fallback: drop `definitionWindow`.
      if (result.definitionWindow !== undefined && measureBytes() > maxBytes) {
        delete result.definitionWindow;
        result.truncated = true;
      }
    }
  }

  return { status: "ok", result };
}

/** Format a resolved `RefsResult` into compact direct-to-edit text with
 *  verbatim disk-indented context windows. Shared by `commands/refs.ts` and
 *  `applyBatchRefsBudget` so batch budgeting measures exact emitted UTF-8 bytes. */
export function formatRefsResultText(result: RefsResult, workspaceRoot: string): string {
  const canonWs = canonicalRoot(workspaceRoot);
  const lines: string[] = [];
  const targetLoc = `${displayRelPath(result.file, canonWs)}:${result.line}`;
  const reexportSuffix =
    result.reexportedFrom !== undefined
      ? ` (re-exported from ${displayRelPath(result.reexportedFrom.file, canonWs)}:${result.reexportedFrom.line})`
      : "";
  lines.push(`${result.symbol} (${result.kind}, ${result.languageId}) in ${targetLoc}${reexportSuffix}`);

  if (result.definitionWindow !== undefined) {
    const def = result.definitionWindow;
    lines.push(`--- definition (${displayRelPath(def.file, canonWs)}:${def.startLine}-${def.endLine}) ---`);
    lines.push(def.text);
  }

  if (result.totalWorkspaceRefs === 0 && result.provenZero) {
    lines.push("0 refs (provenZero)");
  } else if (result.totalWorkspaceRefs === 0) {
    const baseReason = result.unverifiedReason ?? "unknown";
    const extraTestNote =
      result.filteredTestCount !== undefined &&
      result.filteredTestCount > 0 &&
      !baseReason.includes("--no-tests")
        ? `; ${result.filteredTestCount} ${result.filteredTestCount === 1 ? "test ref" : "test refs"} excluded by --no-tests`
        : "";
    lines.push(`0 refs (unverified: ${baseReason}${extraTestNote})`);
  } else {
    const unit = result.totalWorkspaceRefs === 1 && result.shownRefs === 1 ? "ref" : "refs";
    const countLabel =
      result.shownRefs === result.totalWorkspaceRefs
        ? String(result.totalWorkspaceRefs)
        : `${result.shownRefs}/${result.totalWorkspaceRefs}`;
    const suffixParts: string[] = [];
    if (result.filteredTestCount !== undefined && result.filteredTestCount > 0) {
      const testUnit = result.filteredTestCount === 1 ? "test ref" : "test refs";
      suffixParts.push(`${result.filteredTestCount} ${testUnit} excluded by --no-tests`);
    }
    if (result.truncated) {
      suffixParts.push("truncated");
    }
    if (result.unverifiedReason !== undefined && result.unverifiedReason.length > 0) {
      suffixParts.push(`unverified: ${result.unverifiedReason}`);
    }
    const suffix = suffixParts.length > 0 ? ` (${suffixParts.join("; ")})` : "";
    lines.push(`${countLabel} ${unit}${suffix}`);

    for (const w of result.windows) {
      lines.push(`${displayRelPath(w.file, canonWs)}:${w.startLine}-${w.endLine}`);
      lines.push(w.text);
    }
  }

  const inactiveLines = formatInactiveCfgCandidatesLines(result.inactiveCfgCandidates, canonWs);
  if (inactiveLines.length > 0) {
    lines.push(...inactiveLines);
  }

  return lines.join("\n");
}

export function formatBatchRefsOmittedFooter(omittedCount: number): string {
  return omittedCount > 0
    ? `\n... (+${omittedCount} more target(s) omitted by --budget) [split batch into fewer targets or narrow with --no-tests]`
    : "";
}

export interface BatchRefsBudgetItem {
  target: string;
  ok: boolean;
  result?: RefsResult;
  error?: { code: string; message: string };
}

export interface BatchRefsBudgetOutcome<T extends BatchRefsBudgetItem> {
  items: T[];
  truncated: boolean;
  omittedCount: number;
}

function formatBatchRefsItemText(item: BatchRefsBudgetItem, canonWs: string): string {
  if (item.ok && item.result !== undefined) {
    return formatRefsResultText(item.result, canonWs);
  }
  const err = item.error ?? { code: "internal", message: "refs failed" };
  return `${item.target}: ${err.code}: ${err.message}`;
}

function syncBatchInactiveUnverifiedReason(
  reason: string | undefined,
  shownInactive: number,
  fallbackTotal: number,
): string {
  const pattern = /(\d+)(?:\s+of\s+(\d+))?\s+inactive #\[cfg\(feature\)\] candidate\(s\)(?:\s+\(truncated\))?/;
  const match = reason !== undefined ? pattern.exec(reason) : null;
  if (match !== null) {
    const parsedTotal = Number.parseInt(match[2] ?? match[1], 10);
    const total = Math.max(
      shownInactive,
      Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : fallbackTotal,
      fallbackTotal,
    );
    const replacement = `${shownInactive} of ${total} inactive #[cfg(feature)] candidate(s) (truncated)`;
    return reason!.replace(pattern, replacement);
  }
  const total = Math.max(shownInactive, fallbackTotal);
  const note = `${shownInactive} of ${total} inactive #[cfg(feature)] candidate(s) (truncated)`;
  return reason !== undefined && reason.trim().length > 0 ? `${reason}; ${note}` : note;
}

/** Share a single UTF-8 byte budget across a multi-target `c80 refs` batch:
 *  water-fill trims trailing reference windows from the longest resolved items
 *  first (keeping `definitionWindow` and `totalWorkspaceRefs` intact), then
 *  trims `inactiveCfgCandidates`, then `definitionWindow`, and finally omits
 *  trailing items while prioritizing `ok: true` targets ahead of failed items
 *  so partial-success exit `0` is preserved. `--budget 0` stays unlimited. */
export function applyBatchRefsBudget<T extends BatchRefsBudgetItem>(params: {
  items: readonly T[];
  budget: number;
  workspaceRoot: string;
}): BatchRefsBudgetOutcome<T> {
  const { items, budget, workspaceRoot } = params;
  if (!Number.isInteger(budget) || budget <= 0 || items.length === 0) {
    return { items: [...items], truncated: false, omittedCount: 0 };
  }

  const canonWs = canonicalRoot(workspaceRoot);
  const rawMaxBytes = budget * 4;
  const maxBytes = budget <= DEFAULT_REFS_BUDGET ? Math.min(rawMaxBytes, REFS_SHELL_SAFE_BYTES) : rawMaxBytes;
  const sepBytes = Buffer.byteLength("\n---\n", "utf8");
  const trailingNewlineBytes = 1;

  const working: T[] = items.map((it) =>
    it.ok && it.result !== undefined
      ? {
          ...it,
          result: {
            ...it.result,
            refs: [...it.result.refs],
            windows: [...it.result.windows],
            ...(it.result.inactiveCfgCandidates !== undefined
              ? { inactiveCfgCandidates: [...it.result.inactiveCfgCandidates] }
              : {}),
          },
        }
      : it,
  );

  const sectionBytes = working.map((it) => Buffer.byteLength(formatBatchRefsItemText(it, canonWs), "utf8"));
  let totalBytes =
    sectionBytes.reduce((sum, b) => sum + b, 0) +
    Math.max(0, working.length - 1) * sepBytes +
    trailingNewlineBytes;
  if (totalBytes <= maxBytes) {
    return { items: [...items], truncated: false, omittedCount: 0 };
  }

  const updateItemBytes = (idx: number): void => {
    const nextBytes = Buffer.byteLength(formatBatchRefsItemText(working[idx], canonWs), "utf8");
    totalBytes += nextBytes - sectionBytes[idx];
    sectionBytes[idx] = nextBytes;
  };

  // Pass 1: Water-fill trim trailing reference windows from the longest resolved
  // items first, keeping `definitionWindow` and `totalWorkspaceRefs` intact.
  while (totalBytes > maxBytes) {
    let bestIdx = -1;
    let bestBytes = -1;
    let bestWinCount = -1;
    for (let i = 0; i < working.length; i++) {
      const it = working[i];
      if (!it.ok || it.result === undefined || it.result.windows.length === 0) {
        continue;
      }
      if (
        sectionBytes[i] > bestBytes ||
        (sectionBytes[i] === bestBytes && it.result.windows.length > bestWinCount)
      ) {
        bestBytes = sectionBytes[i];
        bestWinCount = it.result.windows.length;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const res = working[bestIdx].result!;
    const survivingWindows = res.windows.slice(0, -1);
    const survivingRefs = res.refs.filter((r) =>
      survivingWindows.some(
        (w) => (w.file === r.file || canonicalRoot(w.file) === canonicalRoot(r.file)) && r.line >= w.startLine && r.line <= w.endLine,
      ),
    );
    let nextUnverified = res.unverifiedReason;
    if (survivingRefs.length === 0 && res.totalWorkspaceRefs > 0) {
      const note = "references were truncated by --budget bound";
      if (nextUnverified === undefined) {
        nextUnverified = note;
      } else if (!nextUnverified.includes(note)) {
        nextUnverified = `${nextUnverified}; ${note}`;
      }
    }
    const nextRes: RefsResult = {
      ...res,
      refs: survivingRefs,
      windows: survivingWindows,
      shownRefs: survivingRefs.length,
      truncated: true,
      provenZero: false,
      ...(nextUnverified !== undefined ? { unverifiedReason: nextUnverified } : {}),
    };
    working[bestIdx] = { ...working[bestIdx], result: nextRes };
    updateItemBytes(bestIdx);
  }

  // Pass 2: Trim trailing inactive `#[cfg(feature)]` candidates from longest items.
  const initialInactiveCounts = working.map((it) =>
    it.ok && it.result !== undefined ? (it.result.inactiveCfgCandidates?.length ?? 0) : 0,
  );
  while (totalBytes > maxBytes) {
    let bestIdx = -1;
    let bestBytes = -1;
    for (let i = 0; i < working.length; i++) {
      const it = working[i];
      if (!it.ok || it.result === undefined || (it.result.inactiveCfgCandidates?.length ?? 0) === 0) {
        continue;
      }
      if (sectionBytes[i] > bestBytes) {
        bestBytes = sectionBytes[i];
        bestIdx = i;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const res = working[bestIdx].result!;
    const nextInactive = res.inactiveCfgCandidates!.slice(0, -1);
    const nextRes: RefsResult = {
      ...res,
      truncated: true,
      provenZero: false,
      unverifiedReason: syncBatchInactiveUnverifiedReason(
        res.unverifiedReason,
        nextInactive.length,
        initialInactiveCounts[bestIdx],
      ),
    };
    if (nextInactive.length > 0) {
      nextRes.inactiveCfgCandidates = nextInactive;
    } else {
      delete nextRes.inactiveCfgCandidates;
    }
    working[bestIdx] = { ...working[bestIdx], result: nextRes };
    updateItemBytes(bestIdx);
  }

  // Pass 3: Drop `definitionWindow` from longest items only after ref windows
  // and inactive candidates are already exhausted.
  while (totalBytes > maxBytes) {
    let bestIdx = -1;
    let bestBytes = -1;
    for (let i = 0; i < working.length; i++) {
      const it = working[i];
      if (!it.ok || it.result === undefined || it.result.definitionWindow === undefined) {
        continue;
      }
      if (sectionBytes[i] > bestBytes) {
        bestBytes = sectionBytes[i];
        bestIdx = i;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const nextRes: RefsResult = { ...working[bestIdx].result!, truncated: true };
    delete nextRes.definitionWindow;
    working[bestIdx] = { ...working[bestIdx], result: nextRes };
    updateItemBytes(bestIdx);
  }

  if (totalBytes <= maxBytes) {
    return { items: working, truncated: true, omittedCount: 0 };
  }

  // Pass 4: Omit trailing items while prioritizing `ok: true` targets ahead of
  // failed items so partial-success exit `0` is preserved and original relative
  // order among admitted targets stays intact.
  const totalItems = working.length;
  const anyOk = working.some((it) => it.ok);
  const okIndices: number[] = [];
  const failedIndices: number[] = [];
  for (let i = 0; i < totalItems; i++) {
    if (working[i].ok) {
      okIndices.push(i);
    } else {
      failedIndices.push(i);
    }
  }
  const priorityOrder = [...okIndices, ...failedIndices];
  const picked: number[] = [];
  let pickedOkCount = 0;
  let runningBytes = 0;
  for (const idx of priorityOrder) {
    if (!working[idx].ok && anyOk && pickedOkCount === 0) {
      break;
    }
    const newLen = picked.length + 1;
    const omitted = totalItems - newLen;
    const footerBytes = Buffer.byteLength(formatBatchRefsOmittedFooter(omitted), "utf8");
    const candidateBytes =
      runningBytes + sectionBytes[idx] + (newLen - 1) * sepBytes + footerBytes + trailingNewlineBytes;
    if (candidateBytes <= maxBytes) {
      picked.push(idx);
      runningBytes += sectionBytes[idx];
      if (working[idx].ok) {
        pickedOkCount += 1;
      }
    }
  }

  if (picked.length === 0) {
    const firstOkIdx = working.findIndex((it) => it.ok);
    picked.push(firstOkIdx >= 0 ? firstOkIdx : 0);
  }
  picked.sort((a, b) => a - b);
  const omittedCount = totalItems - picked.length;
  return {
    items: picked.map((idx) => working[idx]),
    truncated: true,
    omittedCount,
  };
}
