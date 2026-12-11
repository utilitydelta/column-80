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
import type { ReferenceLocation, ReferenceQuery, SourceCursor } from "../core/extraction";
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
  isInsideWorkspace,
  isTestReferenceSite,
  isWorkspaceOwnedFile,
  type LineSpan0,
  type UsageWindowEntry,
} from "./callersCore";
import { canonicalRoot } from "./paths";
import { csharpRestoreHealthFor, type CSharpRestoreHealth } from "./roslynDiscovery";
import {
  discoverCargoOptionalFeatures,
  extractCandidateFeatureNames,
  isSiteInDefiniteInactiveRustCfg,
  scanInactiveRustFeatureCandidates,
  type CargoOptionalFeatures,
  type InactiveCfgCandidate,
  type RustInactiveCfgSpan,
} from "./rustFeatures";
import {
  collectVerbatimWindows,
  MAX_CONTEXT_LINES,
  MIN_CONTEXT_LINES,
  splitNormalizedLines,
} from "./verbatimWindows";

export type { InactiveCfgCandidate };

export const DEFAULT_REFS_BUDGET = 2_000;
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
}

export interface RefsParams {
  file: string;
  languageId: string;
  projectRoot: string;
  workspaceRoot: string;
  target: CallableSpec;
  /** When true, exclude test references before slicing to `maxRefs` and `budget`. */
  noTests?: boolean;
  /** Verbatim context lines above and below each reference site (`0..20`, default `1`). */
  context?: number;
  /** Maximum reference sites to emit (`>= 1`, default `25`). */
  maxRefs?: number;
  /** Token budget (`>= 0`, `0` = unlimited, default `2000`). */
  budget?: number;
  /** Optional pre-computed C# NuGet restore health. */
  restoreHealth?: CSharpRestoreHealth;
}

export type RefsOutcomeData =
  | { status: "ok"; result: RefsResult }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

export interface RefsExtractor extends DocumentSymbolCapable {
  references?(cursor: SourceCursor, query?: ReferenceQuery): Promise<ReferenceLocation[]>;
  isAlive?(): boolean;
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
): number {
  const headerLine = `${symbol} (${kind}, ${languageId}) in ${displayRelPath(file, workspaceRoot)}:${defLine}\n`;
  const summaryMarginBytes = 128;
  return Buffer.byteLength(headerLine, "utf8") + summaryMarginBytes;
}

/** Execute the full `c80 refs` pipeline against a ready extractor. Callers in
 *  `c80d` must hold the per-extractor shared RW-lock across this call so
 *  `diskSync` cannot mutate overlays mid-query. */
export async function refsWithExtractor(
  extractor: RefsExtractor,
  params: RefsParams,
): Promise<RefsOutcomeData> {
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
    allowLineFallback: true,
  });
  if (resolved.status !== "ok") {
    return resolved;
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
        )
      : 0;

  if (capped.length > 0) {
    const maxWindowBytes = budget > 0 ? budget * 4 - headerOverhead : 0;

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
  let truncated = hitMaxRefs || windowsTruncated || shownRefs < totalWorkspaceRefs;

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

  let inactiveCfgCandidates: InactiveCfgCandidate[] | undefined;
  if (params.languageId === "rust") {
    let activeWindowsBytes = 0;
    for (const w of windows) {
      activeWindowsBytes += Buffer.byteLength(
        `${displayRelPath(w.file, workspaceRoot)}:${w.startLine}-${w.endLine}\n${w.text}\n`,
        "utf8",
      );
    }
    const inactiveMaxBytes =
      budget > 0
        ? Math.max(
            1,
            Math.min(
              Math.max(1, budget * 4 - headerOverhead - activeWindowsBytes),
              Math.max(1024, Math.floor((budget * 4) / 2)),
            ),
          )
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
      includeWindows: true,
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
  }

  const result: RefsResult = {
    symbol: target.symbol,
    kind: target.kind,
    file,
    line: target.defLine,
    languageId: params.languageId,
    refs,
    windows,
    totalWorkspaceRefs,
    shownRefs,
    truncated,
    externalCount,
    ...(params.noTests === true && filteredTestCount > 0 ? { filteredTestCount } : {}),
    ...(inactiveCfgCandidates !== undefined ? { inactiveCfgCandidates } : {}),
    provenZero,
    ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
  };

  return { status: "ok", result };
}
