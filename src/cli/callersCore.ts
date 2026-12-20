/**
 * Headless `c80 callers` core orchestration: resolves a callable target inside
 * a file, walks direct incoming callers under `criticizeBlast` honesty rules,
 * and optionally enriches with workspace-only `--usages` windows and `--reach`
 * callee contracts.
 *
 * Pure over an injected `CallersExtractor` seam so every language transport
 * (`RaLspExtractor`, `GoLspExtractor`, `PyLspExtractor`, `TsLsExtractor`) and
 * unit-test fake shares the exact same `provenZero` and workspace-boundary
 * invariants.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import type { CallHierarchyCapable, CallHierarchyIncomingCall, CallHierarchyItem } from "../core/callHierarchyLsp";
import { type CallerNode, walkCallers } from "../core/callWalk";
import { BLAST_BOUNDS, BLAST_HANG_GUARD_MS, countIsSupported, unsupportedNote } from "../core/criticizeBlast";
import { criticizeLangFor } from "../core/criticizeLang";
import { reachQueries } from "../core/criticizeReach";
import { sliceFunction } from "../core/criticizeSlice";
import type { SourceCursor, SurfaceExtractor } from "../core/extraction";
import { type ReachEntry, resolveWorkspaceReach } from "../core/reachResolver";
import { classifyTestNode, type ClassifyLang } from "../core/testClassify";
import {
  collectVerbatimWindows,
  DEFAULT_USAGE_CONTEXT,
  MAX_CONTEXT_LINES,
  MIN_CONTEXT_LINES,
  splitNormalizedLines,
  type VerbatimSite,
} from "./verbatimWindows";
import {
  type AmbiguousCandidate,
  type CallableSpec,
  type DocumentSymbolCapable,
  type EnclosingRustTraitImpl,
  isCSharpUsingDirectiveLine,
  resolveCallableTarget,
} from "./addressing";
import { isIgnoredWorkspaceDepDir } from "./ignoreDirs";
import {
  findCSharpTestMethodSpans,
  findRustCfgTestModSpans,
  isRustCfgTestPredicate,
  isTestFilePath,
  isTestReferenceSite,
  scanRustTestSpans,
  skipRustAngleBracketsSafe,
  type LineSpan0,
} from "./testSite";

export {
  findCSharpTestMethodSpans,
  findRustCfgTestModSpans,
  isRustCfgTestPredicate,
  isTestFilePath,
  isTestReferenceSite,
  skipRustAngleBracketsSafe,
  type LineSpan0,
};
import { findCSharpTopLevelArrow } from "./outlineCore";
import { canonicalRoot } from "./paths";
import { csharpRestoreHealthFor, type CSharpRestoreHealth } from "./roslynDiscovery";
import {
  checkRustFileCargoMembership,
  extractCandidateFeatureNames,
  formatInactiveCfgCandidatesLines,
  scanInactiveRustFeatureCandidates,
  type InactiveCfgCandidate,
} from "./rustFeatures";
import { resolveRustPublicReexportHop, type RustReexportOrigin } from "./rustReexports";

export type { InactiveCfgCandidate, ReachEntry };

export interface CallerEntry {
  name: string;
  file: string;
  /** 1-based call site line (or caller definition line when `fromRanges` is empty). */
  line: number;
  /** 1-based column. */
  column: number;
  /** 1-based definition line of the calling function. */
  callerDefLine: number;
  inWorkspace: boolean;
  /** True when the caller is classified as a test or test helper. */
  isTest?: boolean;
  /** Trimmed source line at the call site, when readable from disk. */
  snippet?: string;
}

export interface UsageWindowEntry {
  file: string;
  /** 1-based inclusive start line. */
  startLine: number;
  /** 1-based inclusive end line. */
  endLine: number;
  text: string;
}

export interface CallersResult {
  symbol: string;
  file: string;
  /** 1-based definition line of the target callable. */
  line: number;
  languageId: string;
  callers: CallerEntry[];
  /** Total workspace callers/call-sites found. */
  blastCount: number;
  /** True ONLY when `callHierarchyProvider` succeeded cleanly with 0 callers,
   *  0 failed requests, and no bound hit. */
  provenZero: boolean;
  /** Populated whenever `provenZero` is false and `callers` is empty, or when
   *  any partial failure occurred. */
  unverifiedReason?: string;
  truncated: boolean;
  /** Count of test callers excluded when `--no-tests` was passed (omitted when 0 or not passed). */
  filteredTestCount?: number;
  /** Rust call-site candidates found inside inactive `#[cfg(feature = "...")]` spans. */
  inactiveCfgCandidates?: InactiveCfgCandidate[];
  usages?: UsageWindowEntry[];
  reach?: ReachEntry[];
  /** Populated ONLY when a Rust callable was resolved through a barrel `pub use` re-export. */
  reexportedFrom?: RustReexportOrigin;
}

export interface CallersParams {
  file: string;
  languageId: string;
  projectRoot: string;
  workspaceRoot: string;
  target: CallableSpec;
  usages: boolean;
  /** Context lines above and below each usage window when `usages` is true (0..20, default 2). */
  context?: number;
  reach: boolean;
  maxCallers: number;
  /** When true, exclude test callers before slicing to `maxCallers`. */
  noTests?: boolean;
  /** Token budget (`>= 0`, `0` = unlimited, default `2000`). */
  budget?: number;
  /** When true, skip `supportsCallHierarchy`, `prepareCallHierarchy`, and
   *  `incomingCalls` completely (zero call-hierarchy LSP traffic), while still
   *  resolving the target callable and optional `reach`. */
  skipCallers?: boolean;
  /** Optional pre-computed C# NuGet restore health (reused from workspace
   *  discovery when available). */
  restoreHealth?: CSharpRestoreHealth;
  /** Optional hook to open/sync a resolved sibling target file before querying LSP. */
  ensureOpen?: (filePath: string) => Promise<void>;
}

export type CallersOutcomeData =
  | { status: "ok"; result: CallersResult }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

export type CallersExtractor = DocumentSymbolCapable &
  CallHierarchyCapable &
  Partial<Pick<SurfaceExtractor, "references" | "definition">> & {
    verifyRustLinked?: (cursor: SourceCursor) => Promise<boolean>;
  };

const NO_CALL_HIERARCHY_ITEM_REASON = "language server could not place a call-hierarchy item at target cursor";

/** Format an actionable `unverifiedReason` when a Rust trait-impl method has
 *  zero direct callers/refs (since generic or `dyn Trait` dispatch bypasses
 *  concrete impl call hierarchy / references). */
export function formatRustTraitImplUnverifiedReason(
  verb: "callers" | "refs",
  symbol: string,
  enclosing: EnclosingRustTraitImpl,
  file: string,
  workspaceRoot: string,
): string {
  const leafName = symbol.split("::").pop() ?? symbol;
  const rel = path.relative(workspaceRoot, file);
  const relPath =
    rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)
      ? rel.split(path.sep).join("/")
      : file;
  const sameFileTraitSpec = enclosing.traitQueryPath ?? enclosing.traitTail;
  const advised = enclosing.traitInSameFile
    ? `c80 ${verb} ${relPath}::${sameFileTraitSpec}::${leafName}`
    : `c80 ${verb} ${enclosing.traitTail}::${leafName} --lang rs`;
  const kindWord = verb === "callers" ? "calls" : "references";
  return `rust-trait-impl-dispatch: '${symbol}' implements trait '${enclosing.traitPath}'; ${kindWord} via generic or dyn trait dispatch do not appear on concrete impl methods; query the trait method instead: ${advised}`;
}

export const DEFAULT_MAX_CALLERS = 200;
export const CLI_DIRECT_CALLER_BOUND = 5000;
export const DEFAULT_CALLERS_BUDGET = 2_000;
export const CALLERS_SHELL_SAFE_BYTES = 9_500;

const USAGE_WINDOW_MAX_CHARS = 4000;



/** Strict canonical path-boundary check. Trailing `path.sep` prevents sibling
 *  prefix collisions such as `/tmp/ws` matching `/tmp/ws-external/file.ts`. */
export function isInsideWorkspace(candidatePath: string, canonicalWorkspaceRoot: string): boolean {
  const realCandidate = canonicalRoot(candidatePath);
  const realRoot = canonicalRoot(canonicalWorkspaceRoot);
  return realCandidate === realRoot || realCandidate.startsWith(`${realRoot}${path.sep}`);
}

/** True when `candidatePath` lies inside `canonicalWorkspaceRoot` AND none of
 *  its workspace-relative path segments belong to an installed dependency,
 *  virtualenv, or VCS metadata directory. Ancestor segments above
 *  `canonicalWorkspaceRoot` are never inspected. */
export function isWorkspaceOwnedFile(candidatePath: string, canonicalWorkspaceRoot: string): boolean {
  if (!isInsideWorkspace(candidatePath, canonicalWorkspaceRoot)) {
    return false;
  }
  const rel = path.relative(canonicalRoot(canonicalWorkspaceRoot), canonicalRoot(candidatePath));
  if (rel.length === 0) {
    return true;
  }
  for (const segment of rel.split(path.sep)) {
    if (isIgnoredWorkspaceDepDir(segment)) {
      return false;
    }
  }
  return true;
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

function readDiskLines(filePath: string, cache: Map<string, readonly string[] | undefined>): readonly string[] | undefined {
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

function toCallerNode(item: CallHierarchyItem): CallerNode {
  const filePath = canonicalFileForUri(item.uri) ?? item.uri;
  return {
    name: item.name,
    filePath,
    line: item.range.start.line,
    nameLine: item.selectionRange.start.line,
    handle: item,
  };
}

function classifyLangFor(languageId: string): ClassifyLang | undefined {
  switch (languageId) {
    case "rust":
      return "rust";
    case "go":
      return "go";
    case "csharp":
      return "csharp";
    case "python":
      return "python";
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return "typescript";
    default:
      return undefined;
  }
}

/** Deterministic 5-language test-caller classifier: uses brace-balanced spans
 *  for C# (matching `isTestReferenceSite`, including `[TestClass]`/`[TestFixture]`
 *  helpers with no 3-line lookback bleed), and for other languages delegates to
 *  read-only core `classifyTestNode`, path/directory conventions, and Rust
 *  brace-balanced `#[cfg(test)] mod` / `#[test]` detection. */
export function isTestCaller(input: {
  languageId: string;
  name: string;
  filePath: string;
  workspaceRoot: string;
  inWorkspace: boolean;
  lines: readonly string[] | undefined;
  rangeStartLine0: number;
  selectionStartLine0: number;
  rustCfgTestCache?: Map<string, LineSpan0[]>;
  csharpTestSpanCache?: Map<string, LineSpan0[]>;
}): boolean {
  if (input.languageId === "csharp") {
    if (isTestFilePath(input.languageId, input.filePath, input.workspaceRoot, input.inWorkspace)) {
      return true;
    }
    if (input.lines === undefined) {
      return false;
    }
    let spans = input.csharpTestSpanCache?.get(input.filePath);
    if (spans === undefined) {
      spans = findCSharpTestMethodSpans(input.lines, input.filePath);
      input.csharpTestSpanCache?.set(input.filePath, spans);
    }
    return spans.some(
      (span) => input.selectionStartLine0 >= span.startLine0 && input.selectionStartLine0 <= span.endLine0,
    );
  }

  const lang = classifyLangFor(input.languageId);
  if (
    lang !== undefined &&
    classifyTestNode(lang, {
      name: input.name,
      filePath: input.filePath,
      lines: input.lines,
      rangeStartLine: input.rangeStartLine0,
      selectionStartLine: input.selectionStartLine0,
    }) === "test"
  ) {
    return true;
  }

  if (isTestFilePath(input.languageId, input.filePath, input.workspaceRoot, input.inWorkspace)) {
    return true;
  }

  if (input.languageId === "rust" && input.lines !== undefined) {
    let spans = input.rustCfgTestCache?.get(input.filePath);
    if (spans === undefined) {
      spans = scanRustTestSpans(input.lines, true, true);
      input.rustCfgTestCache?.set(input.filePath, spans);
    }
    return spans.some(
      (span) => input.selectionStartLine0 >= span.startLine0 && input.selectionStartLine0 <= span.endLine0,
    );
  }

  return false;
}

function flattenIncomingCalls(
  calls: readonly CallHierarchyIncomingCall[],
  workspaceRoot: string,
  languageId: string,
  lineCache: Map<string, readonly string[] | undefined>,
): { entries: CallerEntry[]; unmappedCount: number } {
  const entries: CallerEntry[] = [];
  const seen = new Set<string>();
  const rustCfgTestCache = new Map<string, LineSpan0[]>();
  const csharpTestSpanCache = new Map<string, LineSpan0[]>();
  let unmappedCount = 0;

  for (const call of calls) {
    const from = call.from;
    const callerFile = canonicalFileForUri(from.uri);
    if (callerFile === undefined) {
      unmappedCount += Math.max(1, call.fromRanges.length);
      continue;
    }
    const inWorkspace = isWorkspaceOwnedFile(callerFile, workspaceRoot);
    const callerDefLine = from.selectionRange.start.line + 1;
    const diskLines = readDiskLines(callerFile, lineCache);
    const callerIsTest = isTestCaller({
      languageId,
      name: from.name,
      filePath: callerFile,
      workspaceRoot,
      inWorkspace,
      lines: diskLines,
      rangeStartLine0: from.range.start.line,
      selectionStartLine0: from.selectionRange.start.line,
      rustCfgTestCache,
      csharpTestSpanCache,
    });

    const pushSite = (line0: number, char0: number): void => {
      const line1 = line0 + 1;
      const col1 = char0 + 1;
      // Deduplicate identical call sites (pyright can emit duplicate fromRanges
      // for the same method invocation).
      const key = `${callerFile}\u0000${line1}\u0000${col1}\u0000${from.name}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      const rawLine = diskLines !== undefined && line0 >= 0 && line0 < diskLines.length ? diskLines[line0] : undefined;
      const snippet = rawLine !== undefined ? rawLine.trim() : undefined;
      entries.push({
        name: from.name,
        file: callerFile,
        line: line1,
        column: col1,
        callerDefLine,
        inWorkspace,
        isTest: callerIsTest,
        ...(snippet !== undefined ? { snippet } : {}),
      });
    };

    if (call.fromRanges.length > 0) {
      for (const range of call.fromRanges) {
        pushSite(range.start.line, range.start.character);
      }
    } else {
      pushSite(from.selectionRange.start.line, from.selectionRange.start.character);
    }
  }

  // Prioritize workspace production callers ahead of workspace test callers
  // ahead of external callers so `--max-callers` never buries production sites.
  entries.sort(
    (a, b) =>
      Number(b.inWorkspace) - Number(a.inWorkspace) ||
      Number(a.isTest === true) - Number(b.isTest === true) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.name.localeCompare(b.name),
  );
  return { entries, unmappedCount };
}

export function isImportLine(line: string | undefined, languageId?: string): boolean {
  const trimmed = (line ?? "").trim();
  if (trimmed.length === 0) {
    return false;
  }
  switch (languageId) {
    case "csharp":
      return isCSharpUsingDirectiveLine(trimmed);
    case "rust":
      return /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:use(?:\s+|::)|extern\s+crate\s+)/.test(trimmed);
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return /^import(?:\s+|\{|[*'"])/.test(trimmed);
    case "python":
      return /^(?:import\s+|from(?:\s+[A-Za-z_][\w.]*|\s*\.+(?:[A-Za-z_][\w.]*)?)\s+import(?:\s|\(|\*|\\|$))/.test(
        trimmed,
      );
    case "go":
      return /^import(?:\s+|\()/.test(trimmed);
    default:
      return /^(?:import(?:\s+|\{|[*'"(])|from(?:\s+[A-Za-z_][\w.]*|\s*\.+(?:[A-Za-z_][\w.]*)?)\s+import(?:\s|\(|\*|\\|$)|(?:pub(?:\s*\([^)]*\))?\s+)?(?:use(?:\s+|::)|extern\s+crate\s+))/.test(
        trimmed,
      );
  }
}

/** Collect workspace-only verbatim usage windows for `cursor` via `src/cli/verbatimWindows.ts`. */
async function collectWorkspaceUsages(
  extractor: CallersExtractor,
  cursor: { uri: string; line: number; character: number },
  targetFile: string,
  workspaceRoot: string,
  languageId: string,
  lineCache: Map<string, readonly string[] | undefined>,
  noTests: boolean,
  contextLines: number,
  budget: number,
): Promise<{ windows: UsageWindowEntry[]; truncated: boolean }> {
  if (typeof extractor.references !== "function") {
    return { windows: [], truncated: false };
  }
  let refs: Awaited<ReturnType<NonNullable<CallersExtractor["references"]>>>;
  try {
    // Do not pre-cap before filtering by workspace: out-of-workspace references
    // returned first by a server would otherwise starve real workspace usages.
    refs = await extractor.references(cursor, {
      includeDeclaration: false,
    });
  } catch {
    return { windows: [], truncated: false };
  }

  const rustCfgTestCache = new Map<string, LineSpan0[]>();
  const csharpTestSpanCache = new Map<string, LineSpan0[]>();
  const callSites: VerbatimSite[] = [];
  const importSites: VerbatimSite[] = [];
  for (const ref of refs) {
    const refPath = canonicalFileForUri(ref.uri);
    if (refPath === undefined || !isWorkspaceOwnedFile(refPath, workspaceRoot)) {
      continue;
    }
    const lines = readDiskLines(refPath, lineCache);
    // Exclude test references before slicing so high-fan-in test suites never
    // crowd out production usage windows under `--no-tests`.
    if (
      noTests &&
      isTestReferenceSite({
        languageId,
        filePath: refPath,
        workspaceRoot,
        inWorkspace: true,
        lines,
        line0: ref.line,
        rustCfgTestCache,
        csharpTestSpanCache,
      })
    ) {
      continue;
    }
    const site: VerbatimSite = { file: refPath, line: ref.line };
    if (isImportLine(lines?.[ref.line], languageId)) {
      importSites.push(site);
    } else {
      callSites.push(site);
    }
  }
  // Prefer actual call sites over bare import lines when claiming windows and
  // covered line ranges, and never let a file's redundant `use`/`import` line
  // glue onto or steal window slots from real call sites in the same file.
  // For C#, skip `using` / `global using` lines outright so directive-only
  // files never appear in `--usages`.
  const callSiteFiles = new Set(callSites.map((s) => s.file));
  const fallbackImportSites = importSites.filter((s) => !callSiteFiles.has(s.file));
  const orderedSites =
    languageId === "csharp"
      ? callSites
      : [...callSites, ...fallbackImportSites];

  // Defense-in-depth: enforce workspace ownership inside readLines as well.
  const readWorkspaceLines = (filePath: string): readonly string[] | undefined => {
    const canon = canonicalRoot(filePath);
    if (!isWorkspaceOwnedFile(canon, workspaceRoot)) {
      return undefined;
    }
    return readDiskLines(canon, lineCache);
  };

  const maxBytes = maxBytesForCallersBudget(budget);
  const { windows, truncated } = collectVerbatimWindows(orderedSites, {
    linesBefore: contextLines,
    linesAfter: contextLines,
    maxWindows: 0,
    maxChars: maxBytes > 0 ? maxBytes : 0,
    measureBytes: maxBytes > 0,
    stopOnBudgetOverflow: maxBytes > 0,
    exclude: { file: targetFile, line: cursor.line },
    readLines: readWorkspaceLines,
  });

  const out: UsageWindowEntry[] = [];
  for (const w of windows) {
    if (!isWorkspaceOwnedFile(w.file, workspaceRoot)) {
      continue;
    }
    out.push({
      file: w.file,
      startLine: w.startLine,
      endLine: w.endLine,
      text: w.text,
    });
  }
  return { windows: out, truncated };
}

/** Collect direct workspace callees via `src/core/reachResolver.ts`. Only ever
 *  invoked when `--reach` is explicitly requested (zero `definition()` calls otherwise). */
async function collectWorkspaceReach(
  extractor: CallersExtractor,
  targetFile: string,
  targetUri: string,
  symbol: string,
  rangeStartLine: number,
  rangeEndLine: number,
  languageId: string,
  workspaceRoot: string,
  lineCache: Map<string, readonly string[] | undefined>,
): Promise<ReachEntry[]> {
  if (typeof extractor.definition !== "function") {
    return [];
  }
  const lang = criticizeLangFor(languageId);
  if (lang === undefined) {
    return [];
  }
  const docLines = readDiskLines(targetFile, lineCache);
  if (docLines === undefined) {
    return [];
  }
  const fn = sliceFunction(docLines, rangeStartLine, rangeEndLine, symbol, lang);
  if (fn === undefined) {
    return [];
  }
  const queries = reachQueries(fn, lang);
  if (queries.length === 0) {
    return [];
  }
  const entries = await resolveWorkspaceReach(
    {
      fileUri: targetUri,
      filePath: targetFile,
      queries,
      fnRange: { from: rangeStartLine, to: rangeEndLine },
      lang,
    },
    {
      definition: (cursor) => extractor.definition!(cursor),
      readLines: (filePath) => readDiskLines(filePath, lineCache),
      isInWorkspace: (filePath) =>
        isWorkspaceOwnedFile(filePath, workspaceRoot) ||
        (filePath === targetFile && isInsideWorkspace(filePath, workspaceRoot)),
      uriToPath: canonicalFileForUri,
    },
  );
  if (languageId === "csharp") {
    return entries.map((entry) => {
      const arrowIdx = findCSharpTopLevelArrow(entry.signature);
      if (arrowIdx >= 0) {
        return { ...entry, signature: entry.signature.slice(0, arrowIdx).trim() };
      }
      return entry;
    });
  }
  return entries;
}

interface DirectCallersSummary {
  callers: CallerEntry[];
  blastCount: number;
  provenZero: boolean;
  unverifiedReason?: string;
  truncated: boolean;
  filteredTestCount: number;
  activeSiteKeys: Set<string>;
}

async function collectDirectCallers(
  extractor: CallersExtractor,
  cursor: { uri: string; line: number; character: number },
  file: string,
  workspaceRoot: string,
  params: CallersParams,
  maxCallers: number,
  lineCache: Map<string, readonly string[] | undefined>,
): Promise<DirectCallersSummary> {
  if (!extractor.supportsCallHierarchy()) {
    return {
      callers: [],
      blastCount: 0,
      provenZero: false,
      unverifiedReason:
        params.languageId === "csharp"
          ? "call-hierarchy-unsupported: Roslyn server does not advertise callHierarchyProvider"
          : "language server does not advertise callHierarchyProvider",
      truncated: false,
      filteredTestCount: 0,
      activeSiteKeys: new Set<string>(),
    };
  }

  let items: CallHierarchyItem[] | undefined;
  let prepareError: string | undefined;
  try {
    items = await extractor.prepareCallHierarchy(cursor);
  } catch (err) {
    prepareError = err instanceof Error ? err.message : String(err);
  }

  if (prepareError !== undefined) {
    return {
      callers: [],
      blastCount: 0,
      provenZero: false,
      unverifiedReason: `prepareCallHierarchy failed: ${prepareError}`,
      truncated: false,
      filteredTestCount: 0,
      activeSiteKeys: new Set<string>(),
    };
  }
  if (items === undefined || items.length === 0) {
    return {
      callers: [],
      blastCount: 0,
      provenZero: false,
      unverifiedReason: NO_CALL_HIERARCHY_ITEM_REASON,
      truncated: false,
      filteredTestCount: 0,
      activeSiteKeys: new Set<string>(),
    };
  }

  const collectedCalls: CallHierarchyIncomingCall[] = [];
  const totalNodeCap = Math.max(CLI_DIRECT_CALLER_BOUND, maxCallers);
  let admittedSoFar = 0;
  let walkStoppedByNodes = false;
  let unsupportedWalkReason: string | undefined;

  // Walk EVERY item returned by `prepareCallHierarchy` (overloads, split
  // impls, or multi-root items); discarding `items[1..N]` can turn real
  // callers into a false `provenZero: true`.
  for (const rootItem of items) {
    let itemIncomingError: string | undefined;
    const walkBounds = {
      ...BLAST_BOUNDS,
      N_MAX: Math.max(0, totalNodeCap - admittedSoFar),
    };
    const walkResult = await walkCallers({
      target: toCallerNode(rootItem),
      resolveCallers: async (node) => {
        try {
          const incoming = await extractor.incomingCalls(node.handle as CallHierarchyItem);
          collectedCalls.push(...incoming);
          return incoming.map((c) => toCallerNode(c.from));
        } catch (err) {
          itemIncomingError = err instanceof Error ? err.message : String(err);
          throw err;
        }
      },
      classify: () => "test",
      inScope: () => true,
      bounds: walkBounds,
      hangGuardMs: BLAST_HANG_GUARD_MS,
    });
    admittedSoFar += walkResult.nodesAdmitted;
    if (walkResult.stoppedBy === "nodes") {
      walkStoppedByNodes = true;
    }
    if (!countIsSupported(walkResult) && unsupportedWalkReason === undefined) {
      const note =
        walkResult.stoppedBy === "nodes" && walkResult.failedRequests === 0 && walkResult.outOfScope === 0
          ? `the caller walk hit its ${totalNodeCap}-node bound, so no call-site count was produced`
          : unsupportedNote(walkResult);
      unsupportedWalkReason = itemIncomingError !== undefined ? `${note}: ${itemIncomingError}` : note;
    }
  }

  const { entries: allEntries, unmappedCount } = flattenIncomingCalls(
    collectedCalls,
    workspaceRoot,
    params.languageId,
    lineCache,
  );
  const activeSiteKeys = new Set<string>();
  for (const entry of allEntries) {
    activeSiteKeys.add(`${entry.file}\u0000${entry.line}`);
  }

  let filteredTestCount = 0;
  let population = allEntries;
  if (params.noTests === true) {
    const nonTests = allEntries.filter((c) => c.isTest !== true);
    filteredTestCount = allEntries.length - nonTests.length;
    population = nonTests;
  }

  const blastCount = population.filter((c) => c.inWorkspace).length;
  const hitMaxCallers = population.length > maxCallers;
  const walkSupported = unsupportedWalkReason === undefined;
  const truncated = hitMaxCallers || walkStoppedByNodes;
  const callers = hitMaxCallers ? population.slice(0, maxCallers) : population;

  let provenZero = false;
  let unverifiedReason: string | undefined;
  const unmappedNote =
    unmappedCount > 0
      ? `language server reported ${unmappedCount} incoming caller(s) with unmappable non-file URIs`
      : undefined;
  if (!walkSupported) {
    unverifiedReason =
      unmappedNote !== undefined ? `${unsupportedWalkReason}; ${unmappedNote}` : unsupportedWalkReason;
  } else if (truncated) {
    const reasons: string[] = [];
    if (callers.length === 0) {
      reasons.push("caller walk was truncated by --max-callers bound");
    }
    if (unmappedNote !== undefined) {
      reasons.push(unmappedNote);
    }
    if (reasons.length > 0) {
      unverifiedReason = reasons.join("; ");
    }
  } else if (unmappedNote !== undefined) {
    unverifiedReason = unmappedNote;
  } else if (params.noTests === true && filteredTestCount > 0 && population.length === 0) {
    unverifiedReason = `0 production callers (${filteredTestCount} test caller(s) excluded by --no-tests)`;
  } else if (allEntries.length === 0 && collectedCalls.length === 0) {
    if (params.languageId === "csharp") {
      const health = params.restoreHealth ?? csharpRestoreHealthFor(params.projectRoot, file);
      if (!health.restored) {
        const names = health.unrestoredProjects.map((p) => path.basename(p)).join(", ");
        unverifiedReason =
          health.warning ?? `roslyn-unrestored-project: ${names} missing obj/project.assets.json`;
      } else {
        unverifiedReason =
          "roslyn-unverified-warm: Roslyn call hierarchy does not prove zero callers across interface/implementation dispatch or incomplete solution loads";
      }
    } else {
      provenZero = true;
    }
  }

  return {
    callers,
    blastCount,
    provenZero,
    ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
    truncated,
    filteredTestCount,
    activeSiteKeys,
  };
}

interface InactiveCallerOverlay {
  provenZero: boolean;
  unverifiedReason?: string;
  inactiveCfgCandidates?: InactiveCfgCandidate[];
  inactiveTruncated: boolean;
  targetHasInactiveGuard?: boolean;
}

function applyRustInactiveFeatureHonesty(
  direct: DirectCallersSummary,
  params: CallersParams,
  workspaceRoot: string,
  file: string,
  targetDefLine: number,
  targetSymbol: string,
  usageContext: number,
  budget: number,
  lineCache: Map<string, readonly string[] | undefined>,
): InactiveCallerOverlay {
  let provenZero = direct.provenZero;
  let unverifiedReason = direct.unverifiedReason;
  if (params.languageId !== "rust" || params.skipCallers === true) {
    return {
      provenZero,
      ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
      inactiveTruncated: false,
    };
  }

  const budgetBytes = maxBytesForCallersBudget(budget);
  const inactiveMaxWindowBytes =
    budget === 0 ? 0 : Math.max(USAGE_WINDOW_MAX_CHARS, budgetBytes);

  const inactiveScan = scanInactiveRustFeatureCandidates({
    workspaceRoot,
    projectRoot: params.projectRoot,
    targetFile: file,
    targetDefLine0: targetDefLine - 1,
    targetSymbol,
    mode: "callers",
    activeSites: direct.activeSiteKeys,
    noTests: params.noTests === true,
    includeWindows: params.usages,
    contextLines: usageContext,
    maxWindowBytes: inactiveMaxWindowBytes,
    lineCache,
  });
  const inactiveCfgCandidates = inactiveScan.candidates.length > 0 ? inactiveScan.candidates : undefined;
  const inactiveTruncated = inactiveScan.truncatedCount > 0;
  const totalInactive = inactiveScan.candidates.length + inactiveScan.truncatedCount;
  const candidateFeatures = extractCandidateFeatureNames(inactiveScan.candidates);
  const allInactiveFeatures = [
    ...new Set([
      ...(inactiveScan.targetInactiveGuard?.features ?? []),
      ...candidateFeatures,
      ...inactiveScan.truncatedFeatures,
      ...inactiveScan.filteredTestFeatures,
    ]),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const shownLabel = inactiveTruncated
    ? `${inactiveScan.candidates.length} of ${totalInactive} inactive #[cfg(feature)] candidate(s) (truncated)`
    : `${inactiveScan.candidates.length} inactive #[cfg(feature)] candidate(s)`;

  if (inactiveScan.targetInactiveGuard !== undefined) {
    provenZero = false;
    const guardExpr = inactiveScan.targetInactiveGuard.featureExpr;
    const featSuffix = allInactiveFeatures.length > 0 ? `: ${allInactiveFeatures.join(", ")}` : "";
    unverifiedReason =
      inactiveScan.candidates.length > 0
        ? `target is gated by inactive #[cfg(${guardExpr})]; found ${shownLabel}${featSuffix}`
        : inactiveScan.filteredTestCount > 0
          ? `target is gated by inactive #[cfg(${guardExpr})] (${inactiveScan.filteredTestCount} inactive test candidate(s) excluded by --no-tests)`
          : `target is gated by inactive #[cfg(${guardExpr})] (rust-analyzer indexes default Cargo features only)`;
  } else if (inactiveScan.candidates.length > 0) {
    provenZero = false;
    const featList = allInactiveFeatures.join(", ");
    const candReason =
      direct.callers.length === 0
        ? `0 active callers, but ${shownLabel}: ${featList}`
        : `${direct.callers.length} active caller(s), plus ${shownLabel}: ${featList}`;
    unverifiedReason =
      unverifiedReason !== undefined && !unverifiedReason.includes("inactive #[cfg(feature)]")
        ? `${unverifiedReason}; ${candReason}`
        : candReason;
  } else if (params.noTests === true && inactiveScan.filteredTestCount > 0) {
    provenZero = false;
    if (direct.callers.length === 0) {
      const featList = inactiveScan.filteredTestFeatures.join(", ");
      const testReason = `0 active callers (${inactiveScan.filteredTestCount} inactive #[cfg(feature)] test candidate(s) excluded by --no-tests: ${featList})`;
      unverifiedReason = unverifiedReason !== undefined ? `${unverifiedReason}; ${testReason}` : testReason;
    }
  } else if (inactiveScan.skippedFiles > 0 && provenZero) {
    provenZero = false;
    unverifiedReason = `inactive #[cfg(feature)] scan skipped ${inactiveScan.skippedFiles} large or unreadable Rust file(s)`;
  }

  return {
    provenZero,
    ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
    ...(inactiveCfgCandidates !== undefined ? { inactiveCfgCandidates } : {}),
    inactiveTruncated,
    ...(inactiveScan.targetInactiveGuard !== undefined ? { targetHasInactiveGuard: true } : {}),
  };
}

async function resolveCallersViaRustReexport(
  extractor: CallersExtractor,
  params: CallersParams,
  file: string,
  symbolSpec: string,
  hopDepth: number,
  visitedReexports: Set<string>,
  entryOrigin?: RustReexportOrigin,
): Promise<CallersOutcomeData | undefined> {
  let rawText: string | undefined;
  try {
    rawText = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const reexportHop = await resolveRustPublicReexportHop<CallersResult>({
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
      const inner = await callersWithExtractor(
        extractor,
        { ...params, file: targetFile, target },
        { hopDepth: nextHopDepth, visited, entryOrigin: origin },
      );
      if (inner.status === "ok") {
        return {
          status: "ok",
          value: inner.result,
          symbol: inner.result.symbol,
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

async function applyRustCallersHonesty(
  extractor: CallersExtractor,
  direct: DirectCallersSummary,
  params: CallersParams,
  workspaceRoot: string,
  file: string,
  target: {
    defLine: number;
    symbol: string;
    cursor: SourceCursor;
    enclosingRustTraitImpl?: EnclosingRustTraitImpl;
  },
  usageContext: number,
  budget: number,
  lineCache: Map<string, readonly string[] | undefined>,
): Promise<InactiveCallerOverlay> {
  if (params.languageId !== "rust" || params.skipCallers === true) {
    return {
      provenZero: direct.provenZero,
      ...(direct.unverifiedReason !== undefined ? { unverifiedReason: direct.unverifiedReason } : {}),
      inactiveTruncated: false,
    };
  }

  const effectiveProjectRoot = canonicalRoot(params.projectRoot || workspaceRoot);
  const directZeroUnmasked =
    direct.callers.length === 0 &&
    direct.filteredTestCount === 0 &&
    (direct.unverifiedReason === undefined || direct.unverifiedReason === NO_CALL_HIERARCHY_ITEM_REASON);
  const rustDetachedFromCargo = directZeroUnmasked
    ? checkRustFileCargoMembership(file, effectiveProjectRoot)
    : { attached: true };

  if (!rustDetachedFromCargo.attached) {
    return {
      provenZero: false,
      unverifiedReason: `rust-detached-file: ${rustDetachedFromCargo.reason ?? "file is not part of a loaded Cargo crate"}; zero callers cannot be proved`,
      inactiveTruncated: false,
    };
  }

  const honesty = applyRustInactiveFeatureHonesty(
    direct,
    params,
    workspaceRoot,
    file,
    target.defLine,
    target.symbol,
    usageContext,
    budget,
    lineCache,
  );

  // Verify semantic module linkage BEFORE trait-impl advice and even when
  // lexical inactive-#[cfg(feature)] candidates exist elsewhere in the crate;
  // skip only when the target itself is gated by an inactive #[cfg(...)].
  if (
    directZeroUnmasked &&
    honesty.targetHasInactiveGuard !== true &&
    typeof extractor.verifyRustLinked === "function"
  ) {
    let linked = true;
    try {
      linked = await extractor.verifyRustLinked(target.cursor);
    } catch {
      linked = false;
    }
    if (!linked) {
      return {
        provenZero: false,
        unverifiedReason:
          "rust-detached-file: file is not linked into the loaded Cargo crate module graph (rust-analyzer resolved neither definition nor hover); zero callers cannot be proved",
        inactiveTruncated: false,
      };
    }
  }

  let provenZero = honesty.provenZero;
  let unverifiedReason = honesty.unverifiedReason;
  if (direct.callers.length === 0 && target.enclosingRustTraitImpl !== undefined) {
    provenZero = false;
    const traitReason = formatRustTraitImplUnverifiedReason(
      "callers",
      target.symbol,
      target.enclosingRustTraitImpl,
      file,
      workspaceRoot,
    );
    unverifiedReason =
      unverifiedReason !== undefined ? `${traitReason}; ${unverifiedReason}` : traitReason;
  }

  return {
    provenZero,
    ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
    ...(honesty.inactiveCfgCandidates !== undefined ? { inactiveCfgCandidates: honesty.inactiveCfgCandidates } : {}),
    inactiveTruncated: honesty.inactiveTruncated,
  };
}

function normalizeCallersBounds(params: CallersParams): {
  maxCallers: number;
  usageContext: number;
  budget: number;
} {
  const maxCallers =
    Number.isInteger(params.maxCallers) && (params.maxCallers as number) >= 1
      ? (params.maxCallers as number)
      : DEFAULT_MAX_CALLERS;
  const usageContext =
    params.context !== undefined &&
    Number.isInteger(params.context) &&
    params.context >= MIN_CONTEXT_LINES &&
    params.context <= MAX_CONTEXT_LINES
      ? params.context
      : DEFAULT_USAGE_CONTEXT;
  const budget =
    params.budget !== undefined && Number.isInteger(params.budget) && params.budget >= 0
      ? params.budget
      : DEFAULT_CALLERS_BUDGET;
  return { maxCallers, usageContext, budget };
}

function emptyDirectCallersSummary(): DirectCallersSummary {
  return {
    callers: [],
    blastCount: 0,
    provenZero: false,
    truncated: false,
    filteredTestCount: 0,
    activeSiteKeys: new Set<string>(),
  };
}

function finalizeCallersResult(args: {
  target: { symbol: string; defLine: number };
  file: string;
  workspaceRoot: string;
  params: CallersParams;
  direct: DirectCallersSummary;
  honesty: InactiveCallerOverlay;
  usagesCollected: { windows: UsageWindowEntry[]; truncated: boolean } | undefined;
  reach: ReachEntry[] | undefined;
  budget: number;
  entryOrigin?: RustReexportOrigin;
}): CallersResult {
  const { target, file, workspaceRoot, params, direct, honesty, usagesCollected, reach, budget, entryOrigin } = args;
  const rawResult: CallersResult = {
    symbol: target.symbol,
    file,
    line: target.defLine,
    languageId: params.languageId,
    callers: direct.callers,
    blastCount: direct.blastCount,
    provenZero: honesty.provenZero,
    ...(honesty.unverifiedReason !== undefined ? { unverifiedReason: honesty.unverifiedReason } : {}),
    truncated: direct.truncated || honesty.inactiveTruncated,
    ...(params.noTests === true && direct.filteredTestCount > 0 ? { filteredTestCount: direct.filteredTestCount } : {}),
    ...(honesty.inactiveCfgCandidates !== undefined ? { inactiveCfgCandidates: honesty.inactiveCfgCandidates } : {}),
    ...(usagesCollected !== undefined ? { usages: usagesCollected.windows } : {}),
    ...(reach !== undefined ? { reach } : {}),
    ...(entryOrigin !== undefined ? { reexportedFrom: entryOrigin } : {}),
  };
  return budget > 0
    ? applyCallersBudget(rawResult, workspaceRoot, budget, {
        usagesPreTruncated: usagesCollected?.truncated === true,
      })
    : rawResult;
}

/** Execute the full `c80 callers` pipeline against a ready extractor. Callers
 *  in `c80d` must hold the per-extractor shared RW-lock across this entire call
 *  so `diskSync` cannot invalidate `CallHierarchyItem` handles mid-walk. */
export async function callersWithExtractor(
  extractor: CallersExtractor,
  params: CallersParams,
  reexportState?: { hopDepth: number; visited: Set<string>; entryOrigin?: RustReexportOrigin },
): Promise<CallersOutcomeData> {
  const file = canonicalRoot(params.file);
  const workspaceRoot = canonicalRoot(params.workspaceRoot);
  const { maxCallers, usageContext, budget } = normalizeCallersBounds(params);

  const resolved = await resolveCallableTarget(extractor, file, params.target, "lsp", params.languageId, {
    noTests: params.noTests === true,
    workspaceRoot,
  });
  if (resolved.status !== "ok") {
    if (resolved.status === "not-found" && params.languageId === "rust" && params.target.kind === "symbol") {
      const hopped = await resolveCallersViaRustReexport(
        extractor,
        params,
        file,
        params.target.symbolSpec,
        reexportState?.hopDepth ?? 0,
        reexportState?.visited ?? new Set<string>(),
        reexportState?.entryOrigin,
      );
      if (hopped !== undefined) {
        return hopped;
      }
    }
    return resolved;
  }

  const target = resolved.target;
  const lineCache = new Map<string, readonly string[] | undefined>();
  // Skip call-hierarchy requests completely when callers are disabled (e.g. `c80 pack --no-callers`).
  const direct =
    params.skipCallers === true
      ? emptyDirectCallersSummary()
      : await collectDirectCallers(extractor, target.cursor, file, workspaceRoot, params, maxCallers, lineCache);

  const honesty = await applyRustCallersHonesty(
    extractor,
    direct,
    params,
    workspaceRoot,
    file,
    target,
    usageContext,
    budget,
    lineCache,
  );

  const usagesCollected = params.usages
    ? await collectWorkspaceUsages(
        extractor,
        target.cursor,
        file,
        workspaceRoot,
        params.languageId,
        lineCache,
        params.noTests === true,
        usageContext,
        budget,
      )
    : undefined;

  const reach = params.reach
    ? await collectWorkspaceReach(
        extractor,
        file,
        target.cursor.uri,
        target.symbol,
        target.rangeStartLine,
        target.rangeEndLine,
        params.languageId,
        workspaceRoot,
        lineCache,
      )
    : undefined;

  const result = finalizeCallersResult({
    target,
    file,
    workspaceRoot,
    params,
    direct,
    honesty,
    usagesCollected,
    reach,
    budget,
    entryOrigin: reexportState?.entryOrigin,
  });

  return { status: "ok", result };
}

function displayCallersPath(absPath: string, workspaceRoot: string): string {
  const realFile = canonicalRoot(absPath);
  const realRoot = canonicalRoot(workspaceRoot);
  if (isInsideWorkspace(realFile, realRoot)) {
    const rel = path.relative(realRoot, realFile);
    if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return realFile;
}

/** Format a resolved `CallersResult` into compact scannable text. Shared with
 *  `applyCallersBudget` and `applyBatchCallersBudget` so budgeting measures
 *  exact emitted UTF-8 bytes. */
export function formatCallersText(result: CallersResult, workspaceRoot: string): string {
  const lines: string[] = [];
  const targetLoc = `${displayCallersPath(result.file, workspaceRoot)}:${result.line}`;
  const reexportSuffix =
    result.reexportedFrom !== undefined
      ? ` (re-exported from ${displayCallersPath(result.reexportedFrom.file, workspaceRoot)}:${result.reexportedFrom.line})`
      : "";
  lines.push(`${result.symbol} (${result.languageId}) in ${targetLoc}${reexportSuffix}`);

  if (result.callers.length === 0 && result.blastCount === 0 && result.provenZero) {
    lines.push("0 callers (provenZero)");
  } else if (result.callers.length === 0 && result.blastCount === 0) {
    const baseReason = result.unverifiedReason ?? "unknown";
    const extraTestNote =
      result.filteredTestCount !== undefined &&
      result.filteredTestCount > 0 &&
      !baseReason.includes("--no-tests")
        ? `; ${result.filteredTestCount} ${result.filteredTestCount === 1 ? "test caller" : "test callers"} excluded by --no-tests`
        : "";
    const truncNote =
      result.truncated && !baseReason.toLowerCase().includes("truncated")
        ? "; truncated"
        : "";
    lines.push(`0 callers (unverified: ${baseReason}${extraTestNote}${truncNote})`);
  } else {
    const unit = result.blastCount === 1 ? "caller" : "callers";
    const suffixParts: string[] = [];
    if (result.filteredTestCount !== undefined && result.filteredTestCount > 0) {
      const testUnit = result.filteredTestCount === 1 ? "test caller" : "test callers";
      suffixParts.push(`${result.filteredTestCount} ${testUnit} excluded by --no-tests`);
    }
    if (result.truncated) {
      suffixParts.push("truncated");
    }
    if (result.unverifiedReason !== undefined && result.unverifiedReason.length > 0) {
      suffixParts.push(`unverified: ${result.unverifiedReason}`);
    }
    const suffix = suffixParts.length > 0 ? ` (${suffixParts.join("; ")})` : "";
    lines.push(`${result.blastCount} ${unit}${suffix}`);
    for (const c of result.callers) {
      const loc = `${displayCallersPath(c.file, workspaceRoot)}:${c.line}`;
      const row = c.snippet !== undefined ? `  ${loc}  ${c.name}  | ${c.snippet}` : `  ${loc}  ${c.name}`;
      lines.push(row);
    }
  }

  const inactiveLines = formatInactiveCfgCandidatesLines(result.inactiveCfgCandidates, workspaceRoot);
  if (inactiveLines.length > 0) {
    lines.push(...inactiveLines);
  }

  if (result.usages !== undefined) {
    lines.push("--- usages ---");
    if (result.usages.length === 0) {
      lines.push("  (none)");
    } else {
      for (const u of result.usages) {
        lines.push(`${displayCallersPath(u.file, workspaceRoot)}:${u.startLine}-${u.endLine}`);
        lines.push(u.text);
      }
    }
  }

  if (result.reach !== undefined) {
    lines.push("--- reach ---");
    if (result.reach.length === 0) {
      lines.push("  (none)");
    } else {
      for (const r of result.reach) {
        lines.push(`  ${displayCallersPath(r.file, workspaceRoot)}:${r.line}  ${r.name}  | ${r.signature}`);
      }
    }
  }

  return lines.join("\n");
}

export function formatBatchCallersOmittedFooter(omittedCount: number): string {
  return omittedCount > 0
    ? `\n... (${omittedCount} target(s) omitted due to --budget; split batch into fewer targets or narrow with --no-tests)`
    : "";
}

export function maxBytesForCallersBudget(budget: number, budgetSpecified = true): number {
  if (!Number.isInteger(budget) || budget <= 0) {
    return 0;
  }
  const rawBytes = budget * 4;
  if (!budgetSpecified || budget <= DEFAULT_CALLERS_BUDGET) {
    return Math.min(rawBytes, CALLERS_SHELL_SAFE_BYTES);
  }
  return rawBytes;
}

function appendBudgetUnverifiedNote(existing: string | undefined, note: string): string {
  if (existing === undefined || existing.length === 0) {
    return note;
  }
  if (existing.includes(note)) {
    return existing;
  }
  return `${existing}; ${note}`;
}

function syncCallersInactiveUnverifiedReason(
  reason: string | undefined,
  shownInactive: number,
  fallbackTotal: number,
  fallbackFeatures: readonly string[],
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
  const featSuffix = fallbackFeatures.length > 0 ? `: ${fallbackFeatures.join(", ")}` : "";
  const note = `${shownInactive} of ${total} inactive #[cfg(feature)] candidate(s) (truncated)${featSuffix}`;
  return reason !== undefined && reason.trim().length > 0 ? `${reason}; ${note}` : note;
}

function markCallersResultBudgetTruncated(r: CallersResult, callersTrimmed = false): void {
  r.truncated = true;
  if (r.callers.length === 0 && (r.blastCount > 0 || callersTrimmed)) {
    r.provenZero = false;
    r.unverifiedReason = appendBudgetUnverifiedNote(r.unverifiedReason, "callers were truncated by --budget bound");
    return;
  }
  if (r.provenZero || (r.callers.length === 0 && r.blastCount === 0 && r.unverifiedReason === undefined)) {
    r.provenZero = false;
    r.unverifiedReason = appendBudgetUnverifiedNote(r.unverifiedReason, "output truncated by --budget bound");
  }
}

function cloneCallersResultForBudget(result: CallersResult): CallersResult {
  return {
    ...result,
    callers: [...result.callers],
    ...(result.usages !== undefined ? { usages: [...result.usages] } : {}),
    ...(result.reach !== undefined ? { reach: [...result.reach] } : {}),
    ...(result.inactiveCfgCandidates !== undefined
      ? { inactiveCfgCandidates: result.inactiveCfgCandidates.map((c) => ({ ...c })) }
      : {}),
  };
}

/** Trim a single `CallersResult` to fit within the UTF-8 byte ceiling implied
 *  by `budget` (including the CLI's trailing newline). Drops trailing whole
 *  items in strict reverse priority order: `reach` -> `usages` ->
 *  `inactiveCfgCandidates` (windows first, then entries) -> `callers`
 *  (preserving `blastCount` and epistemic honesty). `budget === 0` is unlimited. */
export function applyCallersBudget(
  result: CallersResult,
  workspaceRoot: string,
  budget: number,
  opts?: { budgetSpecified?: boolean; usagesPreTruncated?: boolean },
): CallersResult {
  const maxBytes = maxBytesForCallersBudget(budget, opts?.budgetSpecified ?? true);
  if (maxBytes <= 0) {
    return result;
  }

  const canonWs = canonicalRoot(workspaceRoot);
  const measure = (r: CallersResult): number => Buffer.byteLength(formatCallersText(r, canonWs), "utf8") + 1;
  const usagesPreTruncated = opts?.usagesPreTruncated === true;

  if (!usagesPreTruncated && measure(result) <= maxBytes) {
    return result;
  }

  const working = cloneCallersResultForBudget(result);
  let droppedAny = false;

  if (usagesPreTruncated) {
    droppedAny = true;
    // Reverse priority: when `usages` already overflowed collection, drop
    // lower-priority `reach` entries completely before keeping any `reach`.
    if (working.reach !== undefined && working.reach.length > 0) {
      working.reach = [];
    }
    markCallersResultBudgetTruncated(working);
  }

  // Priority 4 (drop first): trailing `reach[]` entries whole.
  while (measure(working) > maxBytes && working.reach !== undefined && working.reach.length > 0) {
    working.reach = working.reach.slice(0, -1);
    droppedAny = true;
    markCallersResultBudgetTruncated(working);
  }

  // Priority 3: trailing `usages[]` windows whole.
  while (measure(working) > maxBytes && working.usages !== undefined && working.usages.length > 0) {
    working.usages = working.usages.slice(0, -1);
    droppedAny = true;
    markCallersResultBudgetTruncated(working);
  }

  // Priority 2: `inactiveCfgCandidates[]` (strip windows first, then drop entries).
  if (working.inactiveCfgCandidates !== undefined && working.inactiveCfgCandidates.length > 0) {
    const initialInactiveCount = working.inactiveCfgCandidates.length;
    const initialInactiveFeatures = extractCandidateFeatureNames(working.inactiveCfgCandidates);
    for (let i = working.inactiveCfgCandidates.length - 1; i >= 0 && measure(working) > maxBytes; i--) {
      if (working.inactiveCfgCandidates[i].window !== undefined) {
        const nextCand = { ...working.inactiveCfgCandidates[i] };
        delete nextCand.window;
        working.inactiveCfgCandidates[i] = nextCand;
        droppedAny = true;
        markCallersResultBudgetTruncated(working);
      }
    }
    while (measure(working) > maxBytes && working.inactiveCfgCandidates.length > 0) {
      working.inactiveCfgCandidates = working.inactiveCfgCandidates.slice(0, -1);
      droppedAny = true;
      working.unverifiedReason = syncCallersInactiveUnverifiedReason(
        working.unverifiedReason,
        working.inactiveCfgCandidates.length,
        initialInactiveCount,
        initialInactiveFeatures,
      );
      markCallersResultBudgetTruncated(working);
    }
    if (working.inactiveCfgCandidates.length === 0) {
      delete working.inactiveCfgCandidates;
    }
  }

  // Priority 1 (drop last): trailing `callers[]` entries whole, preserving `blastCount`.
  while (measure(working) > maxBytes && working.callers.length > 0) {
    working.callers = working.callers.slice(0, -1);
    droppedAny = true;
    markCallersResultBudgetTruncated(working, true);
  }

  // Extreme tiny budget fallback: remove empty section headers (`--- reach ---`, `--- usages ---`).
  if (measure(working) > maxBytes && working.reach !== undefined && working.reach.length === 0) {
    delete working.reach;
    droppedAny = true;
    markCallersResultBudgetTruncated(working);
  }
  if (measure(working) > maxBytes && working.usages !== undefined && working.usages.length === 0) {
    delete working.usages;
    droppedAny = true;
    markCallersResultBudgetTruncated(working);
  }

  return droppedAny ? working : result;
}

export interface BatchCallersBudgetItem {
  target: string;
  ok: boolean;
  result?: CallersResult;
  error?: { code: string; message: string };
}

export interface BatchCallersBudgetOutcome<T extends BatchCallersBudgetItem> {
  items: T[];
  truncated: boolean;
  omittedCount: number;
}

function formatBatchCallersItemText(item: BatchCallersBudgetItem, canonWs: string): string {
  if (item.ok && item.result !== undefined) {
    return formatCallersText(item.result, canonWs);
  }
  const err = item.error ?? { code: "internal", message: "callers failed" };
  return `${item.target}: ${err.code}: ${err.message}`;
}

function trimBatchCallersItemsInPlace<T extends BatchCallersBudgetItem>(
  working: T[],
  maxBytes: number,
  canonWs: string,
  sepBytes: number,
  overheadBytes: number,
): { sectionBytes: number[]; totalBytes: number; trimmedAny: boolean } {
  const sectionBytes = working.map((it) => Buffer.byteLength(formatBatchCallersItemText(it, canonWs), "utf8"));
  let totalBytes =
    sectionBytes.reduce((sum, b) => sum + b, 0) +
    Math.max(0, working.length - 1) * sepBytes +
    overheadBytes;
  if (totalBytes <= maxBytes) {
    return { sectionBytes, totalBytes, trimmedAny: false };
  }

  const initialInactiveCounts = working.map((it) =>
    it.ok && it.result?.inactiveCfgCandidates !== undefined ? it.result.inactiveCfgCandidates.length : 0,
  );
  const initialInactiveFeatures = working.map((it) =>
    it.ok && it.result?.inactiveCfgCandidates !== undefined
      ? extractCandidateFeatureNames(it.result.inactiveCfgCandidates)
      : [],
  );

  let trimmedAny = false;
  const updateItemBytes = (idx: number): void => {
    const nextBytes = Buffer.byteLength(formatBatchCallersItemText(working[idx], canonWs), "utf8");
    totalBytes += nextBytes - sectionBytes[idx];
    sectionBytes[idx] = nextBytes;
  };

  const pickLongest = (predicate: (r: CallersResult) => boolean): number => {
    let bestIdx = -1;
    let bestBytes = -1;
    for (let i = 0; i < working.length; i++) {
      const it = working[i];
      if (!it.ok || it.result === undefined || !predicate(it.result)) {
        continue;
      }
      if (sectionBytes[i] > bestBytes) {
        bestBytes = sectionBytes[i];
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  // Pass 1: Water-fill trim trailing `reach[]` entries.
  while (totalBytes > maxBytes) {
    const idx = pickLongest((r) => (r.reach?.length ?? 0) > 0);
    if (idx < 0) break;
    const res = working[idx].result!;
    res.reach = res.reach!.slice(0, -1);
    trimmedAny = true;
    markCallersResultBudgetTruncated(res);
    updateItemBytes(idx);
  }

  // Pass 2: Water-fill trim trailing `usages[]` windows.
  while (totalBytes > maxBytes) {
    const idx = pickLongest((r) => (r.usages?.length ?? 0) > 0);
    if (idx < 0) break;
    const res = working[idx].result!;
    res.usages = res.usages!.slice(0, -1);
    trimmedAny = true;
    markCallersResultBudgetTruncated(res);
    updateItemBytes(idx);
  }

  // Pass 3a: Strip `.window` from trailing `inactiveCfgCandidates` on longest items.
  while (totalBytes > maxBytes) {
    const idx = pickLongest((r) => (r.inactiveCfgCandidates ?? []).some((c) => c.window !== undefined));
    if (idx < 0) break;
    const res = working[idx].result!;
    const cands = res.inactiveCfgCandidates!;
    for (let k = cands.length - 1; k >= 0; k--) {
      if (cands[k].window !== undefined) {
        const nextCand = { ...cands[k] };
        delete nextCand.window;
        cands[k] = nextCand;
        break;
      }
    }
    trimmedAny = true;
    markCallersResultBudgetTruncated(res);
    updateItemBytes(idx);
  }

  // Pass 3b: Drop trailing `inactiveCfgCandidates` entries whole and sync count/reason.
  while (totalBytes > maxBytes) {
    const idx = pickLongest((r) => (r.inactiveCfgCandidates?.length ?? 0) > 0);
    if (idx < 0) break;
    const res = working[idx].result!;
    const nextInactive = res.inactiveCfgCandidates!.slice(0, -1);
    if (nextInactive.length > 0) {
      res.inactiveCfgCandidates = nextInactive;
    } else {
      delete res.inactiveCfgCandidates;
    }
    trimmedAny = true;
    res.unverifiedReason = syncCallersInactiveUnverifiedReason(
      res.unverifiedReason,
      nextInactive.length,
      initialInactiveCounts[idx],
      initialInactiveFeatures[idx],
    );
    markCallersResultBudgetTruncated(res);
    updateItemBytes(idx);
  }

  // Pass 4: Water-fill trim trailing `callers[]` entries whole (preserving `blastCount`).
  while (totalBytes > maxBytes) {
    const idx = pickLongest((r) => r.callers.length > 0);
    if (idx < 0) break;
    const res = working[idx].result!;
    res.callers = res.callers.slice(0, -1);
    trimmedAny = true;
    markCallersResultBudgetTruncated(res, true);
    updateItemBytes(idx);
  }

  // Pass 4b: Drop empty `--- reach ---` and `--- usages ---` sections before omitting whole targets.
  while (totalBytes > maxBytes) {
    const idx = pickLongest((r) => r.reach !== undefined && r.reach.length === 0);
    if (idx < 0) break;
    const res = working[idx].result!;
    delete res.reach;
    trimmedAny = true;
    markCallersResultBudgetTruncated(res);
    updateItemBytes(idx);
  }
  while (totalBytes > maxBytes) {
    const idx = pickLongest((r) => r.usages !== undefined && r.usages.length === 0);
    if (idx < 0) break;
    const res = working[idx].result!;
    delete res.usages;
    trimmedAny = true;
    markCallersResultBudgetTruncated(res);
    updateItemBytes(idx);
  }

  return { sectionBytes, totalBytes, trimmedAny };
}

/** Share a single UTF-8 byte budget across a multi-target `c80 callers` batch:
 *  water-fill trims trailing `reach`, `usages`, `inactiveCfgCandidates`, and
 *  `callers` from the longest resolved items first, then omits trailing items
 *  while prioritizing `ok: true` targets ahead of failed items so partial-success
 *  exit `0` is preserved. When Pass 5 omits items, surviving items are
 *  re-budgeted from their original untrimmed clones so an omitted oversized item
 *  never guts surviving `ok` targets. `budget === 0` stays unlimited. */
export function applyBatchCallersBudget<T extends BatchCallersBudgetItem>(params: {
  items: readonly T[];
  budget: number;
  workspaceRoot: string;
  budgetSpecified?: boolean;
}): BatchCallersBudgetOutcome<T> {
  const { items, budget, workspaceRoot, budgetSpecified } = params;
  const anyPreTruncated = items.some((it) => it.ok && it.result?.truncated === true);
  const maxBytes = maxBytesForCallersBudget(budget, budgetSpecified ?? true);
  if (maxBytes <= 0 || items.length === 0) {
    return { items: [...items], truncated: anyPreTruncated, omittedCount: 0 };
  }

  const canonWs = canonicalRoot(workspaceRoot);
  const sepBytes = Buffer.byteLength("\n---\n", "utf8");
  const trailingNewlineBytes = 1;

  const working: T[] = items.map((it) =>
    it.ok && it.result !== undefined
      ? { ...it, result: cloneCallersResultForBudget(it.result) }
      : it,
  );

  const firstPass = trimBatchCallersItemsInPlace(working, maxBytes, canonWs, sepBytes, trailingNewlineBytes);
  if (firstPass.totalBytes <= maxBytes) {
    return {
      items: firstPass.trimmedAny ? working : [...items],
      truncated: firstPass.trimmedAny || anyPreTruncated,
      omittedCount: 0,
    };
  }

  const { sectionBytes } = firstPass;

  // Pass 5: Omit trailing items whole, prioritizing `ok: true` ahead of failed
  // items while preserving relative order among admitted items.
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

  const picked: number[] = [];
  let pickedOkCount = 0;
  let omittedAnyOk = false;
  let runningBytes = 0;

  for (const idx of okIndices) {
    const newLen = picked.length + 1;
    const omitted = totalItems - newLen;
    const footerBytes = Buffer.byteLength(formatBatchCallersOmittedFooter(omitted), "utf8");
    const candidateBytes =
      runningBytes + sectionBytes[idx] + (newLen - 1) * sepBytes + footerBytes + trailingNewlineBytes;
    if (candidateBytes <= maxBytes) {
      picked.push(idx);
      runningBytes += sectionBytes[idx];
      pickedOkCount += 1;
    } else {
      omittedAnyOk = true;
      if (pickedOkCount > 0) {
        break;
      }
    }
  }

  if (!omittedAnyOk && (!anyOk || pickedOkCount > 0)) {
    for (const idx of failedIndices) {
      const newLen = picked.length + 1;
      const omitted = totalItems - newLen;
      const footerBytes = Buffer.byteLength(formatBatchCallersOmittedFooter(omitted), "utf8");
      const candidateBytes =
        runningBytes + sectionBytes[idx] + (newLen - 1) * sepBytes + footerBytes + trailingNewlineBytes;
      if (candidateBytes <= maxBytes) {
        picked.push(idx);
        runningBytes += sectionBytes[idx];
      } else if (picked.length > 0) {
        break;
      }
    }
  }

  if (picked.length === 0) {
    const firstOkIdx = working.findIndex((it) => it.ok);
    picked.push(firstOkIdx >= 0 ? firstOkIdx : 0);
  }
  picked.sort((a, b) => a - b);
  const omittedCount = totalItems - picked.length;

  // Re-budget ONLY the surviving `picked` subset from original untrimmed clones
  // against the remaining budget after the omission footer, so omitting an
  // oversized item never leaves surviving `ok` targets gutted at 0 callers.
  if (omittedCount > 0) {
    const freshPicked: T[] = picked.map((idx) => {
      const orig = items[idx];
      return orig.ok && orig.result !== undefined
        ? { ...orig, result: cloneCallersResultForBudget(orig.result) }
        : orig;
    });
    const footerBytes = Buffer.byteLength(formatBatchCallersOmittedFooter(omittedCount), "utf8");
    trimBatchCallersItemsInPlace(freshPicked, maxBytes, canonWs, sepBytes, trailingNewlineBytes + footerBytes);
    return {
      items: freshPicked,
      truncated: true,
      omittedCount,
    };
  }

  return {
    items: picked.map((idx) => working[idx]),
    truncated: true,
    omittedCount: 0,
  };
}
