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
import { classifyTestNode, type ClassifyLang } from "../core/testClassify";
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
  /** When true, exclude test callers before slicing to `maxCallers`. */
  noTests?: boolean;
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
export const CLI_DIRECT_CALLER_BOUND = 5000;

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

const RUST_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

function skipRustRawString(text: string, start: number): number {
  const prev = start > 0 ? text[start - 1] : "";
  if (/[A-Za-z0-9_]/.test(prev)) {
    return -1;
  }
  let rIdx = start;
  if ((text[start] === "b" || text[start] === "c") && text[start + 1] === "r") {
    rIdx = start + 1;
  }
  if (text[rIdx] !== "r") {
    return -1;
  }
  let k = rIdx + 1;
  while (k < text.length && text[k] === "#") {
    k += 1;
  }
  if (text[k] !== '"') {
    return -1;
  }
  const hashes = k - (rIdx + 1);
  let i = k + 1;
  while (i < text.length) {
    if (text[i] === '"') {
      let matched = true;
      for (let h = 1; h <= hashes; h++) {
        if (text[i + h] !== "#") {
          matched = false;
          break;
        }
      }
      if (matched) {
        return i + hashes + 1;
      }
    }
    i += 1;
  }
  return text.length;
}

function skipRustString(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === '"') {
      return i + 1;
    }
    i += 1;
  }
  return text.length;
}

function skipRustBlockComment(text: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < text.length && depth > 0) {
    if (text[i] === "/" && text[i + 1] === "*") {
      depth += 1;
      i += 2;
    } else if (text[i] === "*" && text[i + 1] === "/") {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return i;
}

function skipRustAttribute(text: string, hashIdx: number, inner: boolean): number {
  if (text[hashIdx] !== "#") {
    return -1;
  }
  let i = hashIdx + 1;
  while (i < text.length && /\s/.test(text[i])) {
    i += 1;
  }
  if (inner) {
    if (text[i] !== "!") {
      return -1;
    }
    i += 1;
    while (i < text.length && /\s/.test(text[i])) {
      i += 1;
    }
  }
  if (text[i] !== "[") {
    return -1;
  }
  let depth = 1;
  i += 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
    i += 1;
  }
  return depth === 0 ? i : -1;
}

function skipRustOuterAttribute(text: string, hashIdx: number): number {
  return skipRustAttribute(text, hashIdx, false);
}

function skipRustInnerAttribute(text: string, hashIdx: number): number {
  return skipRustAttribute(text, hashIdx, true);
}

function skipRustDelimited(text: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) depth -= 1;
    i += 1;
  }
  return i;
}

/** Skip a Rust `<...>` generic or qualified-path segment while treating nested
 *  `(...)`, `[...]`, `{...}` blocks (including const-generic expressions such
 *  as `Arr<{ CAP }>`) atomically and ignoring `->` / `=>` arrows. */
function skipRustAngleBrackets(text: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "(") {
      i = skipRustDelimited(text, i, "(", ")");
      continue;
    }
    if (ch === "[") {
      i = skipRustDelimited(text, i, "[", "]");
      continue;
    }
    if (ch === "{") {
      i = skipRustDelimited(text, i, "{", "}");
      continue;
    }
    if ((ch === "-" || ch === "=") && text[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "<") depth += 1;
    else if (ch === ">") depth -= 1;
    i += 1;
  }
  return i;
}

function stripRustCommentsInExpr(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      out += " ";
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = skipRustBlockComment(src, i);
      out += " ";
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(src, i);
      if (end >= 0) {
        out += src.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isRustCfgTestAttr(rawAttr: string): boolean {
  const inner = stripRustCommentsInExpr(rawAttr)
    .replace(/^#\s*!?\s*\[\s*/, "")
    .replace(/\s*\]$/, "")
    .trim();
  const cfgMatch = /^cfg\s*\(([\s\S]*)\)$/.exec(inner);
  if (cfgMatch === null) {
    return false;
  }
  const arg = cfgMatch[1].trim();
  if (arg === "test") {
    return true;
  }
  const allMatch = /^all\s*\(([\s\S]*)\)$/.exec(arg);
  if (allMatch === null) {
    return false;
  }
  // Split top-level comma-separated predicates inside `all(...)` so
  // `all(unix, test)` matches while `all(not(test), unix)` does not.
  const body = allMatch[1];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= body.length; i++) {
    const ch = body[i] ?? ",";
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      if (body.slice(start, i).trim() === "test") {
        return true;
      }
      start = i + 1;
    }
  }
  return false;
}

const RUST_TEST_ATTR_RE = /^#\s*\[\s*(?:::\s*)?(?:[A-Za-z_]\w*\s*::\s*)*(?:test|test_case)\s*(?:\]|\()/;

function isRustTestAttr(rawAttr: string): boolean {
  return RUST_TEST_ATTR_RE.test(stripRustCommentsInExpr(rawAttr).trim());
}

export interface LineSpan0 {
  startLine0: number;
  endLine0: number;
}

const RUST_CFG_TEST_BLOCK_ITEMS = new Set(["mod", "impl", "fn", "trait"]);
const RUST_CFG_TEST_MODIFIERS = new Set(["pub", "unsafe", "async", "const", "default", "extern"]);

function scanRustTestSpans(lines: readonly string[], includeTestAttrFns: boolean): LineSpan0[] {
  if (lines.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  const spans: LineSpan0[] = [];
  const openSpans: Array<{ startLine0: number; depth: number }> = [];
  const blockStartLineByDepth: number[] = [];
  let line0 = 0;
  let braceDepth = 0;
  let pendingCfgTestDepth = -1;
  let pendingTestFnDepth = -1;
  let awaitingBraceDepth = -1;
  let awaitingStartLine0 = -1;

  const countNewlines = (from: number, to: number): number => {
    let n = 0;
    for (let k = from; k < to; k++) {
      if (text[k] === "\n") n += 1;
    }
    return n;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") {
      line0 += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      line0 += 1;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = skipRustBlockComment(text, i);
      line0 += countNewlines(i, end);
      i = end;
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        line0 += countNewlines(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(text, i);
      line0 += countNewlines(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "#") {
      const attrEnd = skipRustOuterAttribute(text, i);
      if (attrEnd > i) {
        const rawAttr = text.slice(i, attrEnd);
        if (isRustCfgTestAttr(rawAttr)) {
          pendingCfgTestDepth = braceDepth;
        } else if (includeTestAttrFns && isRustTestAttr(rawAttr)) {
          pendingTestFnDepth = braceDepth;
        }
        line0 += countNewlines(i, attrEnd);
        i = attrEnd;
        continue;
      }
      const innerEnd = skipRustInnerAttribute(text, i);
      if (innerEnd > i) {
        if (pendingCfgTestDepth === braceDepth) {
          pendingCfgTestDepth = -1;
        }
        if (pendingTestFnDepth === braceDepth) {
          pendingTestFnDepth = -1;
        }
        if (isRustCfgTestAttr(text.slice(i, innerEnd))) {
          if (braceDepth === 0) {
            return [{ startLine0: 0, endLine0: lines.length - 1 }];
          }
          const enclosingDepth = braceDepth - 1;
          if (openSpans.length === 0 || openSpans[openSpans.length - 1].depth < enclosingDepth) {
            openSpans.push({
              startLine0: blockStartLineByDepth[enclosingDepth] ?? line0,
              depth: enclosingDepth,
            });
          }
        }
        line0 += countNewlines(i, innerEnd);
        i = innerEnd;
        continue;
      }
    }
    // Skip `pub(...)` visibility specifiers, parameter/array lists, and
    // generic/const-generic `<...>` segments while awaiting `{` so inline
    // const blocks in types cannot prematurely open a span.
    if (
      ch === "(" &&
      (pendingCfgTestDepth === braceDepth ||
        pendingTestFnDepth === braceDepth ||
        awaitingBraceDepth === braceDepth)
    ) {
      const end = skipRustDelimited(text, i, "(", ")");
      line0 += countNewlines(i, end);
      i = end;
      continue;
    }
    if (ch === "[" && awaitingBraceDepth === braceDepth) {
      const end = skipRustDelimited(text, i, "[", "]");
      line0 += countNewlines(i, end);
      i = end;
      continue;
    }
    if (ch === "<" && awaitingBraceDepth === braceDepth) {
      const end = skipRustAngleBrackets(text, i);
      line0 += countNewlines(i, end);
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      const word = text.slice(i, j);
      if (awaitingBraceDepth !== braceDepth) {
        if (pendingCfgTestDepth === braceDepth) {
          if (RUST_CFG_TEST_BLOCK_ITEMS.has(word)) {
            awaitingBraceDepth = braceDepth;
            awaitingStartLine0 = line0;
          } else if (!RUST_CFG_TEST_MODIFIERS.has(word)) {
            pendingCfgTestDepth = -1;
          }
        }
        if (pendingTestFnDepth === braceDepth) {
          if (word === "fn") {
            awaitingBraceDepth = braceDepth;
            awaitingStartLine0 = line0;
          } else if (!RUST_CFG_TEST_MODIFIERS.has(word)) {
            pendingTestFnDepth = -1;
          }
        }
      }
      i = j;
      continue;
    }
    if (ch === "{") {
      blockStartLineByDepth.push(line0);
      if (awaitingBraceDepth === braceDepth) {
        openSpans.push({ startLine0: awaitingStartLine0 >= 0 ? awaitingStartLine0 : line0, depth: braceDepth });
        awaitingBraceDepth = -1;
        awaitingStartLine0 = -1;
        pendingCfgTestDepth = -1;
        pendingTestFnDepth = -1;
      } else {
        if (pendingCfgTestDepth === braceDepth) {
          pendingCfgTestDepth = -1;
        }
        if (pendingTestFnDepth === braceDepth) {
          pendingTestFnDepth = -1;
        }
      }
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      blockStartLineByDepth.length = Math.min(blockStartLineByDepth.length, braceDepth);
      while (openSpans.length > 0 && openSpans[openSpans.length - 1].depth >= braceDepth) {
        const popped = openSpans.pop()!;
        spans.push({ startLine0: popped.startLine0, endLine0: line0 });
      }
      if (awaitingBraceDepth >= braceDepth) {
        awaitingBraceDepth = -1;
        awaitingStartLine0 = -1;
      }
      if (pendingCfgTestDepth >= braceDepth) {
        pendingCfgTestDepth = -1;
      }
      if (pendingTestFnDepth >= braceDepth) {
        pendingTestFnDepth = -1;
      }
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (awaitingBraceDepth === braceDepth) {
        awaitingBraceDepth = -1;
        awaitingStartLine0 = -1;
      }
      if (pendingCfgTestDepth === braceDepth) {
        pendingCfgTestDepth = -1;
      }
      if (pendingTestFnDepth === braceDepth) {
        pendingTestFnDepth = -1;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  while (openSpans.length > 0) {
    const popped = openSpans.pop()!;
    spans.push({ startLine0: popped.startLine0, endLine0: lines.length - 1 });
  }
  return spans;
}

/** Locate all 0-based inclusive line spans of `#[cfg(test)]` (`mod`, `impl`,
 *  `fn`, `trait`) and inner `#![cfg(test)]` blocks in a Rust source file using
 *  brace-balanced lexical scanning. */
export function findRustCfgTestModSpans(lines: readonly string[]): LineSpan0[] {
  return scanRustTestSpans(lines, false);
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

function isTsLikeLanguage(languageId: string): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

/** Deterministic 5-language test-caller classifier: delegates to read-only core
 *  `classifyTestNode` first, then supplements with path/directory conventions
 *  and Rust brace-balanced `#[cfg(test)] mod` detection for test helpers. */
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
}): boolean {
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

  // Scope directory-segment checks to workspace-relative segments when inside
  // the workspace so ancestor folders above `workspaceRoot` (e.g. `/tmp/test/...`)
  // never falsely classify production files as tests.
  const scopedPosix = input.inWorkspace
    ? path.relative(canonicalRoot(input.workspaceRoot), canonicalRoot(input.filePath)).split(path.sep).join("/")
    : input.filePath.split(path.sep).join("/");
  const base = path.basename(input.filePath);
  const dirSegments = scopedPosix.split("/").slice(0, -1);

  if (input.languageId === "rust") {
    if (dirSegments.includes("tests") || base === "tests.rs" || /_tests?\.rs$/i.test(base)) {
      return true;
    }
    if (input.lines !== undefined) {
      let spans = input.rustCfgTestCache?.get(input.filePath);
      if (spans === undefined) {
        spans = scanRustTestSpans(input.lines, true);
        input.rustCfgTestCache?.set(input.filePath, spans);
      }
      if (
        spans.some(
          (span) => input.selectionStartLine0 >= span.startLine0 && input.selectionStartLine0 <= span.endLine0,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  if (input.languageId === "go") {
    return /_test\.go$/i.test(base);
  }

  if (isTsLikeLanguage(input.languageId)) {
    return (
      /(?:^|\/)(?:__tests__|tests?|spec)\//.test(scopedPosix) ||
      /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(base)
    );
  }

  if (input.languageId === "python") {
    return (
      /(?:^|\/)tests?\//.test(scopedPosix) ||
      /^test_.*\.py$/i.test(base) ||
      /_test\.py$/i.test(base) ||
      /^conftest\.py$/i.test(base)
    );
  }

  if (input.languageId === "csharp") {
    return (
      dirSegments.some((seg) => /(?:^|[._-])tests?$/i.test(seg) || /Tests?$/.test(seg)) ||
      /(?:^|[._-])tests?\.cs$/i.test(base) ||
      /Tests?\.cs$/.test(base)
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
  noTests: boolean,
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

  const rustCfgTestCache = new Map<string, LineSpan0[]>();
  const callSites: UsageSite[] = [];
  const importSites: UsageSite[] = [];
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
      isTestCaller({
        languageId,
        name: "",
        filePath: refPath,
        workspaceRoot,
        inWorkspace: true,
        lines,
        rangeStartLine0: ref.line,
        selectionStartLine0: ref.line,
        rustCfgTestCache,
      })
    ) {
      continue;
    }
    const site: UsageSite = { uri: pathToFileURL(refPath).href, line: ref.line };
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

interface DirectCallersSummary {
  callers: CallerEntry[];
  blastCount: number;
  provenZero: boolean;
  unverifiedReason?: string;
  truncated: boolean;
  filteredTestCount: number;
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
    };
  }
  if (items === undefined || items.length === 0) {
    return {
      callers: [],
      blastCount: 0,
      provenZero: false,
      unverifiedReason: "language server could not place a call-hierarchy item at target cursor",
      truncated: false,
      filteredTestCount: 0,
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
  };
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

  // Skip call-hierarchy requests completely when callers are disabled (e.g. `c80 pack --no-callers`).
  const direct: DirectCallersSummary =
    params.skipCallers === true
      ? { callers: [], blastCount: 0, provenZero: false, truncated: false, filteredTestCount: 0 }
      : await collectDirectCallers(extractor, target.cursor, file, workspaceRoot, params, maxCallers, lineCache);

  const usages = params.usages
    ? await collectWorkspaceUsages(
        extractor,
        target.cursor,
        file,
        workspaceRoot,
        params.languageId,
        lineCache,
        params.noTests === true,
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

  const result: CallersResult = {
    symbol: target.symbol,
    file,
    line: target.defLine,
    languageId: params.languageId,
    callers: direct.callers,
    blastCount: direct.blastCount,
    provenZero: direct.provenZero,
    ...(direct.unverifiedReason !== undefined ? { unverifiedReason: direct.unverifiedReason } : {}),
    truncated: direct.truncated,
    ...(params.noTests === true && direct.filteredTestCount > 0 ? { filteredTestCount: direct.filteredTestCount } : {}),
    ...(usages !== undefined ? { usages } : {}),
    ...(reach !== undefined ? { reach } : {}),
  };

  return { status: "ok", result };
}
