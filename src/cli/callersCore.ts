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
import { fileURLToPath, pathToFileURL } from "url";
import type { CallHierarchyCapable, CallHierarchyIncomingCall, CallHierarchyItem } from "../core/callHierarchyLsp";
import { type CallerNode, walkCallers } from "../core/callWalk";
import { BLAST_BOUNDS, BLAST_HANG_GUARD_MS, countIsSupported, unsupportedNote } from "../core/criticizeBlast";
import { criticizeLangFor } from "../core/criticizeLang";
import { reachQueries } from "../core/criticizeReach";
import { sliceFunction } from "../core/criticizeSlice";
import type { SurfaceExtractor } from "../core/extraction";
import { type ReachEntry, resolveWorkspaceReach } from "../core/reachResolver";
import { type UsageSite, collectUsageWindows } from "../core/usageWindows";
import {
  type AmbiguousCandidate,
  type CallableSpec,
  type DocumentSymbolCapable,
  isCSharpUsingDirectiveLine,
  resolveCallableTarget,
} from "./addressing";
import { findCSharpTopLevelArrow } from "./outlineCore";
import { canonicalRoot } from "./paths";
import { csharpRestoreHealthFor, type CSharpRestoreHealth } from "./roslynDiscovery";

export type { ReachEntry };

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
  usages?: UsageWindowEntry[];
  reach?: ReachEntry[];
}

export interface CallersParams {
  file: string;
  languageId: string;
  projectRoot: string;
  workspaceRoot: string;
  target: CallableSpec;
  usages: boolean;
  reach: boolean;
  maxCallers: number;
  /** When true, skip `supportsCallHierarchy`, `prepareCallHierarchy`, and
   *  `incomingCalls` completely (zero call-hierarchy LSP traffic), while still
   *  resolving the target callable and optional `reach`. */
  skipCallers?: boolean;
  /** Optional pre-computed C# NuGet restore health (reused from workspace
   *  discovery when available). */
  restoreHealth?: CSharpRestoreHealth;
}

export type CallersOutcomeData =
  | { status: "ok"; result: CallersResult }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

export type CallersExtractor = DocumentSymbolCapable &
  CallHierarchyCapable &
  Partial<Pick<SurfaceExtractor, "references" | "definition">>;

export const DEFAULT_MAX_CALLERS = 200;

const USAGE_WINDOW_BOUNDS = {
  maxWindows: 8,
  linesBefore: 2,
  linesAfter: 2,
  maxChars: 4000,
};

const MAX_USAGE_REFERENCES = 100;

/** Directory segments inside a workspace that belong to installed dependencies,
 *  virtual environments, or VCS metadata rather than project-owned source code.
 *  Generic build/source folder names (`dist`, `build`, `target`, `bin`, `obj`)
 *  are intentionally excluded so real `src/bin/` or project-reference `dist/`
 *  fixtures remain workspace-owned. */
const WORKSPACE_DEPENDENCY_DIRS = new Set([
  "node_modules",
  ".venv",
  "venv",
  "site-packages",
  "dist-packages",
  "__pycache__",
  ".tox",
  ".nox",
  "vendor",
  ".git",
]);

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
    if (WORKSPACE_DEPENDENCY_DIRS.has(segment)) {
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
    const lines = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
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

function flattenIncomingCalls(
  calls: readonly CallHierarchyIncomingCall[],
  workspaceRoot: string,
  lineCache: Map<string, readonly string[] | undefined>,
): { entries: CallerEntry[]; unmappedCount: number } {
  const entries: CallerEntry[] = [];
  const seen = new Set<string>();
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

  // Prioritize workspace callers ahead of external callers so `--max-callers`
  // truncation never drops in-workspace call sites behind external ones.
  entries.sort(
    (a, b) =>
      Number(b.inWorkspace) - Number(a.inWorkspace) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.name.localeCompare(b.name),
  );
  return { entries, unmappedCount };
}

export function isImportLine(line: string | undefined, languageId?: string): boolean {
  const trimmed = (line ?? "").trim();
  if (languageId === "csharp") {
    return isCSharpUsingDirectiveLine(trimmed);
  }
  return /^(?:import|from|use)\b/.test(trimmed);
}

/** Collect workspace-only usage windows for `cursor` via `src/core/usageWindows.ts`. */
async function collectWorkspaceUsages(
  extractor: CallersExtractor,
  cursor: { uri: string; line: number; character: number },
  targetFile: string,
  workspaceRoot: string,
  languageId: string,
  lineCache: Map<string, readonly string[] | undefined>,
): Promise<UsageWindowEntry[]> {
  if (typeof extractor.references !== "function") {
    return [];
  }
  let refs: Awaited<ReturnType<NonNullable<CallersExtractor["references"]>>>;
  try {
    // Do not pre-cap before filtering by workspace: out-of-workspace references
    // returned first by a server would otherwise starve real workspace usages.
    refs = await extractor.references(cursor, {
      includeDeclaration: false,
    });
  } catch {
    return [];
  }

  const callSites: UsageSite[] = [];
  const importSites: UsageSite[] = [];
  for (const ref of refs) {
    const refPath = canonicalFileForUri(ref.uri);
    if (refPath === undefined || !isWorkspaceOwnedFile(refPath, workspaceRoot)) {
      continue;
    }
    const site: UsageSite = { uri: pathToFileURL(refPath).href, line: ref.line };
    const lines = readDiskLines(refPath, lineCache);
    if (isImportLine(lines?.[ref.line], languageId)) {
      importSites.push(site);
    } else {
      callSites.push(site);
    }
  }
  // Prefer actual call sites over bare import lines when claiming windows and
  // covered line ranges. For C#, skip `using` / `global using` lines outright
  // so directive-only files never appear in `--usages`.
  const orderedSites =
    languageId === "csharp"
      ? callSites.slice(0, MAX_USAGE_REFERENCES)
      : [...callSites, ...importSites].slice(0, MAX_USAGE_REFERENCES);

  // Defense-in-depth: enforce workspace ownership inside readLines as well.
  const readWorkspaceLines = (uri: string): readonly string[] | undefined => {
    const filePath = canonicalFileForUri(uri);
    if (filePath === undefined || !isWorkspaceOwnedFile(filePath, workspaceRoot)) {
      return undefined;
    }
    return readDiskLines(filePath, lineCache);
  };

  const windows = collectUsageWindows(orderedSites, readWorkspaceLines, USAGE_WINDOW_BOUNDS, {
    uri: pathToFileURL(targetFile).href,
    line: cursor.line,
  });

  const out: UsageWindowEntry[] = [];
  for (const w of windows) {
    const filePath = canonicalFileForUri(w.uri);
    if (filePath === undefined || !isWorkspaceOwnedFile(filePath, workspaceRoot)) {
      continue;
    }
    out.push({
      file: filePath,
      startLine: w.startLine + 1,
      endLine: w.endLine + 1,
      text: w.lines.join("\n"),
    });
  }
  return out;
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

/** Execute the full `c80 callers` pipeline against a ready extractor. Callers
 *  in `c80d` must hold the per-extractor shared RW-lock across this entire call
 *  so `diskSync` cannot invalidate `CallHierarchyItem` handles mid-walk. */
export async function callersWithExtractor(
  extractor: CallersExtractor,
  params: CallersParams,
): Promise<CallersOutcomeData> {
  const file = canonicalRoot(params.file);
  const workspaceRoot = canonicalRoot(params.workspaceRoot);
  const maxCallers = Number.isInteger(params.maxCallers) && params.maxCallers >= 1 ? params.maxCallers : DEFAULT_MAX_CALLERS;

  const resolved = await resolveCallableTarget(extractor, file, params.target, "lsp", params.languageId);
  if (resolved.status !== "ok") {
    return resolved;
  }

  const target = resolved.target;
  const lineCache = new Map<string, readonly string[] | undefined>();

  let callers: CallerEntry[] = [];
  let blastCount = 0;
  let provenZero = false;
  let unverifiedReason: string | undefined;
  let truncated = false;

  if (params.skipCallers === true) {
    // Callers explicitly disabled (e.g. `c80 pack --no-callers`): send zero
    // call-hierarchy requests while keeping target resolution and `--reach`.
  } else if (!extractor.supportsCallHierarchy()) {
    unverifiedReason =
      params.languageId === "csharp"
        ? "call-hierarchy-unsupported: Roslyn server does not advertise callHierarchyProvider"
        : "language server does not advertise callHierarchyProvider";
  } else {
    let items: CallHierarchyItem[] | undefined;
    let prepareError: string | undefined;
    try {
      items = await extractor.prepareCallHierarchy(target.cursor);
    } catch (err) {
      prepareError = err instanceof Error ? err.message : String(err);
    }

    if (prepareError !== undefined) {
      unverifiedReason = `prepareCallHierarchy failed: ${prepareError}`;
    } else if (items === undefined || items.length === 0) {
      unverifiedReason = "language server could not place a call-hierarchy item at target cursor";
    } else {
      const collectedCalls: CallHierarchyIncomingCall[] = [];
      const totalNodeCap = Math.max(BLAST_BOUNDS.N_MAX, maxCallers);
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
          const note = unsupportedNote(walkResult);
          unsupportedWalkReason = itemIncomingError !== undefined ? `${note}: ${itemIncomingError}` : note;
        }
      }

      const { entries: allEntries, unmappedCount } = flattenIncomingCalls(collectedCalls, workspaceRoot, lineCache);
      const workspaceEntries = allEntries.filter((c) => c.inWorkspace);
      blastCount = workspaceEntries.length;

      const hitMaxCallers = allEntries.length > maxCallers;
      const walkSupported = unsupportedWalkReason === undefined;
      truncated = hitMaxCallers || walkStoppedByNodes;
      callers = hitMaxCallers ? allEntries.slice(0, maxCallers) : allEntries;

      const unmappedNote =
        unmappedCount > 0
          ? `language server reported ${unmappedCount} incoming caller(s) with unmappable non-file URIs`
          : undefined;
      if (!walkSupported) {
        provenZero = false;
        unverifiedReason =
          unmappedNote !== undefined ? `${unsupportedWalkReason}; ${unmappedNote}` : unsupportedWalkReason;
      } else if (truncated) {
        provenZero = false;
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
        provenZero = false;
        unverifiedReason = unmappedNote;
      } else if (allEntries.length === 0 && collectedCalls.length === 0) {
        if (params.languageId === "csharp") {
          provenZero = false;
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
      } else {
        provenZero = false;
      }
    }
  }

  const usages = params.usages
    ? await collectWorkspaceUsages(extractor, target.cursor, file, workspaceRoot, params.languageId, lineCache)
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

  const result: CallersResult = {
    symbol: target.symbol,
    file,
    line: target.defLine,
    languageId: params.languageId,
    callers,
    blastCount,
    provenZero,
    ...(unverifiedReason !== undefined ? { unverifiedReason } : {}),
    truncated,
    ...(usages !== undefined ? { usages } : {}),
    ...(reach !== undefined ? { reach } : {}),
  };

  return { status: "ok", result };
}
