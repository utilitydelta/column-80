/**
 * Headless `c80 pack` core orchestration: assembles a one-shot budgeted
 * semantic working set for a callable target (`body` + mined/deduped `shapes` +
 * direct workspace `reach` callees + direct `callers` summary and opt-in
 * workspace-only `usages`) under a single `pool.withRead` lock.
 *
 * Pure over an injected `PackHandle` seam so every language transport and
 * unit-test fake shares identical type mining, transitive def deduplication,
 * zero-work omission guarantees, and priority-ordered `--budget` accounting.
 */
import * as fs from "fs";
import * as path from "path";
import { contextBoundsFor } from "../core/budgetProfile";
import { criticizeLangFor } from "../core/criticizeLang";
import { sliceFunction } from "../core/criticizeSlice";
import { maskLine } from "../core/criticizeTypes";
import { maskNonCode } from "../core/fimInject";
import {
  GO_STD_TYPE_NAMES,
  goImportSpecs,
  goImportedPackageNames,
  parseGoPackageClause,
  parseGoReceiverSymbol,
} from "../core/goExtraction";
import {
  csTypesFromQualifiedUsage,
  goTypesFromQualifiedUsage,
  spanTypesInPlay,
} from "../core/repairTypes";
import {
  matchCSharpOperatorTokenEnd,
  parseCSharpDocSymbolName,
  parseGoQualifiedTypeName,
  resolveCallableTarget,
  skipCSharpStringOrChar,
  splitQualifiedCallableSpec,
  type AmbiguousCandidate,
  type CallableSpec,
  type DocumentSymbolCapable,
} from "./addressing";
import { applyBodyBudget, computeSymbolBodySpan, formatBodyText, type BodyResult } from "./bodyCore";
import {
  isInsideWorkspace,
  type CallerEntry,
  type CallersOutcomeData,
  type CallersParams,
  type InactiveCfgCandidate,
  type ReachEntry,
  type UsageWindowEntry,
} from "./callersCore";
import { extractFileImports, type ImportsSlice } from "./importsSlice";
import { canonicalRoot } from "./paths";
import type { CSharpRestoreHealth } from "./roslynDiscovery";
import { estimateInactiveCandidateBytes, formatInactiveCfgCandidatesLines } from "./rustFeatures";
import {
  CS_CLI_STD_TYPE_NAMES,
  DEFAULT_SHAPE_BUDGET,
  sliceUtf8Safe,
  type ShapeOutcomeData,
  type ShapeParams,
  type ShapeResult,
} from "./shapeCore";
import {
  DEFAULT_USAGE_CONTEXT,
  MAX_CONTEXT_LINES,
  MIN_CONTEXT_LINES,
  splitNormalizedLines,
} from "./verbatimWindows";

export const DEFAULT_PACK_BUDGET = 2_000;
export const PACK_SHELL_SAFE_BYTES = 9_500;
export const DEFAULT_PACK_MAX_TYPES = contextBoundsFor("frontier").rootCap;
export const DEFAULT_PACK_MAX_LINES = 0;
export const DEFAULT_PACK_MAX_CALLERS = 15;

/** Compute the protected token reserve for `callers` + `usages` from the
 *  post-`body`/post-`imports` remaining budget whenever `--usages` is requested,
 *  preventing giant transitive shapes from starving usage windows. */
export function computePackUsagesReserve(remainingTokens: number): number {
  const rem = Math.max(0, Math.floor(remainingTokens));
  return Math.max(Math.min(700, Math.floor(rem * 0.5)), Math.floor(rem * 0.45));
}

export interface PackDroppedItem {
  section: "imports" | "shape" | "reach" | "callers" | "usages";
  name?: string;
  cause: "budget" | "max-types" | "ambiguous" | "not-found" | "truncated";
}

export interface PackCallersSummary {
  blastCount: number;
  provenZero: boolean;
  unverifiedReason?: string;
  truncated: boolean;
  filteredTestCount?: number;
  entries: CallerEntry[];
  inactiveCfgCandidates?: InactiveCfgCandidate[];
  usages?: UsageWindowEntry[];
}

export interface PackResult {
  symbol: string;
  file: string;
  languageId: string;
  body: BodyResult;
  imports?: ImportsSlice;
  shapes?: ShapeResult[];
  reach?: ReachEntry[];
  callers?: PackCallersSummary;
  budget: {
    /** Configured token limit, or `null` when `--budget 0` (unlimited). */
    limitTokens: number | null;
    usedTokens: number;
    truncated: boolean;
    dropped: PackDroppedItem[];
  };
}

export interface PackParams {
  file: string;
  languageId: string;
  projectRoot: string;
  workspaceRoot: string;
  target: CallableSpec;
  /** Non-negative token budget (0 = unlimited). */
  budget: number;
  /** Non-negative candidate type cap (0 = unlimited). */
  maxTypes: number;
  /** Non-negative line cap for target `body` (0 = unlimited). */
  maxLines: number;
  /** Positive cap for caller entries. */
  maxCallers: number;
  /** Optional explicit context lines (`0..20`). When omitted, body uses `0`
   *  and `--usages` uses `DEFAULT_USAGE_CONTEXT` (`2`). */
  context?: number;
  /** When true, pack top-of-file imports immediately after `body`. */
  withImports?: boolean;
  noShapes: boolean;
  noReach: boolean;
  noCallers: boolean;
  noTests?: boolean;
  usages: boolean;
  restoreHealth?: CSharpRestoreHealth;
}

export type PackOutcomeData =
  | { status: "ok"; result: PackResult }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

/** Minimal read-only seam required by `packWithExtractor`, satisfied directly
 *  by every warm extractor handle and by lightweight unit-test fakes. */
export interface PackHandle extends DocumentSymbolCapable {
  shape?(params: ShapeParams): Promise<ShapeOutcomeData>;
  callers?(params: CallersParams): Promise<CallersOutcomeData>;
}

const GO_QUALIFIED_USAGE_RE = /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Z][A-Za-z0-9_]*)\b/g;
const RUST_CHAR_LITERAL_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

/** Derive the default local package identifier for an unaliased Go import path,
 *  mirroring `goImportedPackageNames` (`/vN` major-version suffix and `gopkg.in`
 *  `name.vN` leaf conventions). */
function defaultGoImportName(importPath: string): string {
  const segs = importPath.split("/");
  let last = segs[segs.length - 1];
  if (segs.length > 1 && /^v[2-9][0-9]*$/.test(last)) {
    last = segs[segs.length - 2];
  }
  const gopkgVersioned = /^([A-Za-z][A-Za-z0-9]*)\.v[0-9]+$/.exec(last);
  return gopkgVersioned ? gopkgVersioned[1] : last;
}

/** Locate the nearest enclosing `go.mod` up to `stopRoot` and parse its module path. */
function findNearestGoMod(
  file: string,
  stopRoot: string,
): { goModDir: string; modulePath: string } | undefined {
  let cur = path.dirname(file);
  while (true) {
    const goModPath = path.join(cur, "go.mod");
    try {
      const modText = fs.readFileSync(goModPath, "utf8");
      const m = /^[ \t]*module[ \t]+("?)([^"\s]+)\1/m.exec(modText);
      if (m !== null) {
        return { goModDir: cur, modulePath: m[2] };
      }
    } catch {
      // No readable go.mod at this directory level; keep climbing.
    }
    if (cur === stopRoot) {
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur || !isInsideWorkspace(parent, stopRoot)) {
      break;
    }
    cur = parent;
  }
  return undefined;
}

/** Read-only workspace discovery of actual Go `package <name>` clauses for
 *  unaliased intra-module imports. Go permits directory names that differ from
 *  the package clause (e.g. `dir_alpha` -> `package realcfg`, hyphenated
 *  `my-opts` -> `package myopts`), which path-suffix heuristics alone cannot see. */
export function discoverLocalGoPackageClauses(
  file: string,
  projectRoot: string,
  fullText: string,
): Map<string, string> {
  const out = new Map<string, string>();
  const mod = findNearestGoMod(file, projectRoot);
  if (mod === undefined) {
    return out;
  }
  for (const spec of goImportSpecs(fullText)) {
    if (spec.alias !== undefined || out.has(spec.path)) {
      continue;
    }
    if (spec.path !== mod.modulePath && !spec.path.startsWith(`${mod.modulePath}/`)) {
      continue;
    }
    const rel = spec.path === mod.modulePath ? "" : spec.path.slice(mod.modulePath.length + 1);
    const relSegs = rel.length > 0 ? rel.split("/") : [];
    if (relSegs.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
      continue;
    }
    const pkgDir = relSegs.length > 0 ? path.join(mod.goModDir, ...relSegs) : mod.goModDir;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(pkgDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const goFiles = entries
      .filter(
        (e) =>
          (e.isFile() || e.isSymbolicLink()) &&
          e.name.endsWith(".go") &&
          !e.name.endsWith("_test.go") &&
          !e.name.startsWith(".") &&
          !e.name.startsWith("_"),
      )
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    for (const name of goFiles) {
      let src: string;
      try {
        src = fs.readFileSync(path.join(pkgDir, name), "utf8");
      } catch {
        continue;
      }
      const pkgIdx = src.search(/^[ \t]*package[ \t]+/m);
      const header = pkgIdx >= 0 ? src.slice(0, pkgIdx) : src;
      if (/^[ \t]*\/\/(?:go:build|[ \t]*\+build)[ \t]+ignore(?:\s|$)/m.test(header)) {
        continue;
      }
      const pkg = parseGoPackageClause(src);
      if (pkg !== undefined && pkg !== "main" && !pkg.endsWith("_test")) {
        out.set(spec.path, pkg);
        break;
      }
    }
  }
  return out;
}

export function estimatePackTokens(chars: number): number {
  return chars <= 0 ? 0 : Math.ceil(chars / 4);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function displayPath(absPath: string, workspaceRoot: string): string {
  const realFile = canonicalRoot(absPath);
  if (isInsideWorkspace(realFile, workspaceRoot)) {
    const rel = path.relative(workspaceRoot, realFile);
    if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return realFile;
}

function bareCallableName(symbol: string, languageId: string): string {
  if (languageId === "go") {
    const recv = parseGoReceiverSymbol(symbol);
    if (recv !== undefined) {
      return recv.member;
    }
  }
  if (languageId === "csharp") {
    const { name } = splitQualifiedCallableSpec(symbol);
    return parseCSharpDocSymbolName(name).bareName;
  }
  const parts = symbol.split(/::|\./).filter((p) => p.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : symbol;
}

function isTsLikeLanguage(languageId: string): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

/** Advance past leading whitespace and JS/TS comments starting at `start`. */
function skipTsTrivia(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) {
        return text.length;
      }
      i = nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0) {
        return text.length;
      }
      i = close + 2;
      continue;
    }
    break;
  }
  return i;
}

/** Report whether a TS/JS declaration contains a depth-0 initializer `=`
 *  (excluding `==`, `!=`, `<=`, `>=`, `=>`) before `;` or EOF. Separates typed
 *  class arrow fields (`run: (x: A) => { p: B } = (x) => ...`) from
 *  object-literal block arrows (`run: (x: A) => { const y = 1; }`). */
function tsHasTopLevelAssign(text: string): boolean {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? "";
    if (quote !== undefined) {
      if (ch === "\\" && quote !== "`") {
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) {
        return false;
      }
      i = nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0) {
        return false;
      }
      i = close + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      paren++;
    } else if (ch === ")") {
      paren = Math.max(0, paren - 1);
    } else if (ch === "[") {
      bracket++;
    } else if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
    } else if (ch === "{") {
      brace++;
    } else if (ch === "}") {
      brace = Math.max(0, brace - 1);
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === "<") {
        angle++;
      } else if (ch === ">" && text[i - 1] !== "=" && text[i - 1] !== "-") {
        angle = Math.max(0, angle - 1);
      } else if (angle === 0) {
        if (ch === ";") {
          return false;
        }
        if (ch === "=" && next !== ">" && next !== "=") {
          const prev = text[i - 1] ?? "";
          if (prev !== "=" && prev !== "!" && prev !== "<" && prev !== ">") {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/** Trim trailing body code from a declaration span so single-line bodies
 *  (`fn f(x: A) -> B { C::new() }`, `public int Double(int x) => x * 2;`) stay
 *  in `code` rather than polluting the signature-tier type scan, while
 *  preserving inline Go `struct{}`/`interface{}` and TS `{ ... }` object
 *  return types. */
export function trimSignatureTail(text: string, languageId: string): string {
  if (languageId === "python") {
    let depth = 0;
    let quote: string | undefined;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote !== undefined) {
        if (ch === "\\") {
          i++;
        } else if (ch === quote) {
          quote = undefined;
        }
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === "#") {
        const nl = text.indexOf("\n", i + 1);
        if (nl < 0) {
          break;
        }
        i = nl;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
      } else if (ch === ":" && depth === 0) {
        return text.slice(0, i + 1).trim();
      }
    }
    return text.trim();
  }

  // Brace languages: walk to the body-opening `{` (or initializer `=>`
  // for TS/JS arrow declarations) after balanced parameter parentheses.
  let paren = 0;
  let angle = 0;
  let brace = 0;
  let bracket = 0;
  let openedParen = false;
  let seenTopAssign = false;
  let inReturnType = false;
  let sawArrow = -1;
  let lastToken = "";
  let quote: string | undefined;
  const tsLike = isTsLikeLanguage(languageId);
  const trimmed = text.trimStart();
  const tsStartsWithVarDecl = tsLike && /^(?:export\s+)?(?:const|let|var)\b/.test(trimmed);
  let tsBlockDecl = tsLike && /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\b/.test(trimmed);
  const tsBareArrowHead = tsLike && /^(?:export\s+default\s+)?(?:async\s+)?\(/.test(trimmed);
  const tsTypedPropHead =
    tsLike &&
    !tsStartsWithVarDecl &&
    !tsBlockDecl &&
    !tsBareArrowHead &&
    /^(?:(?:public|private|protected|static|readonly|override|abstract|declare|accessor)\s+)*(?:#?[A-Za-z_$][\w$]*)\s*[?!]?\s*:/.test(
      trimmed,
    );
  const tsTypedDecl = tsStartsWithVarDecl || (tsTypedPropHead && tsHasTopLevelAssign(trimmed));

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? "";
    if (quote !== undefined) {
      if (ch === "\\" && quote !== "`") {
        i++;
      } else if (ch === quote) {
        quote = undefined;
        lastToken = ch;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      i = nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0) {
        break;
      }
      i = close + 1;
      continue;
    }
    if (languageId === "csharp") {
      const strEnd = skipCSharpStringOrChar(text, i);
      if (strEnd >= 0) {
        i = strEnd - 1;
        lastToken = '"';
        continue;
      }
    } else if (languageId === "rust") {
      if (ch === "'") {
        // Rust lifetimes (`'a`, `'static`) share `'` with character literals;
        // only advance past complete char literals so lifetimes never open an
        // unclosed string scan that swallows the body opener `{`.
        const charLit = RUST_CHAR_LITERAL_RE.exec(text.slice(i));
        if (charLit !== null) {
          i += charLit[0].length - 1;
          lastToken = "'";
        }
        continue;
      }
      if (ch === '"') {
        quote = '"';
        continue;
      }
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      if (paren === 0 && angle === 0 && brace === 0 && bracket === 0) {
        openedParen = true;
      }
      paren++;
      continue;
    }
    if (ch === ")") {
      paren = Math.max(0, paren - 1);
      if (paren === 0 && bracket === 0 && angle === 0) {
        lastToken = ")";
      }
      continue;
    }
    if (ch === "[") {
      bracket++;
      continue;
    }
    if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
      if (paren === 0 && bracket === 0 && angle === 0) {
        lastToken = "]";
      }
      continue;
    }
    if (paren > 0 || bracket > 0) {
      continue;
    }
    if (languageId === "csharp" && angle === 0 && brace === 0) {
      const opEnd = matchCSharpOperatorTokenEnd(text, i);
      if (opEnd > i) {
        i = opEnd - 1;
        lastToken = text[opEnd - 1];
        continue;
      }
    }
    if (ch === "<") {
      angle++;
      continue;
    }
    if (ch === ">" && text[i - 1] !== "=" && text[i - 1] !== "-") {
      angle = Math.max(0, angle - 1);
      if (angle === 0) {
        lastToken = ">";
      }
      continue;
    }
    if (angle > 0) {
      continue;
    }
    if (tsLike && brace === 0 && ch === ";" && !seenTopAssign) {
      // Reset per-header state across TypeScript overload signatures so the
      // implementation header's return type and body `{` parse cleanly.
      inReturnType = false;
      openedParen = false;
      sawArrow = -1;
      lastToken = ";";
      continue;
    }
    if (tsLike && brace === 0 && ch === ":" && openedParen && sawArrow < 0) {
      inReturnType = true;
      lastToken = ":";
      continue;
    }
    if (tsLike && brace === 0 && ch === "=" && next !== ">" && next !== "=") {
      const prev = text[i - 1] ?? "";
      if (prev !== "=" && prev !== "!" && prev !== "<" && prev !== ">") {
        // A top-level initializer `=` ends any preceding TS variable/property
        // type annotation (`const f: (a: A) => B = ...`), so discard prior `=>`.
        seenTopAssign = true;
        inReturnType = false;
        sawArrow = -1;
        openedParen = false;
        // Function-expression initializers (`= function (...): (...) => R {`)
        // have a block body opener `{`, so any `=>` after `=` is a return type.
        if (/^(?:async\s+)?function\b/.test(text.slice(skipTsTrivia(text, i + 1)))) {
          tsBlockDecl = true;
        }
        lastToken = "=";
        continue;
      }
    }
    if (languageId === "csharp" && brace === 0 && ch === "=" && next === ">") {
      return text.slice(0, i).trim();
    }
    if (tsLike && brace === 0 && ch === "=" && next === ">") {
      if (!tsBlockDecl && seenTopAssign) {
        // Initializer arrow body opener (`const f = (...) => ...`); stop before body.
        return text.slice(0, i).trim();
      }
      if (!tsBlockDecl && !tsTypedDecl && (openedParen || seenTopAssign) && sawArrow < 0) {
        sawArrow = i;
      }
      lastToken = "=>";
      i++;
      continue;
    }
    if (ch === "{") {
      const isGoInlineTypeBrace =
        languageId === "go" && /\b(?:struct|interface)\s*$/.test(text.slice(0, i));
      const tsAllowsInlineObj = inReturnType || (tsTypedDecl && !seenTopAssign);
      const isTsInlineObjectType =
        tsLike &&
        brace === 0 &&
        tsAllowsInlineObj &&
        (lastToken === ":" ||
          lastToken === "|" ||
          lastToken === "&" ||
          lastToken === "?" ||
          (lastToken === "=>" && (tsBlockDecl || (tsTypedDecl && !seenTopAssign) || !tsBareArrowHead)) ||
          /\b(?:[A-Za-z_$][\w$]*|this)\s+is\s*$/.test(text.slice(0, i)));
      if (
        !isGoInlineTypeBrace &&
        !isTsInlineObjectType &&
        (openedParen || sawArrow >= 0 || languageId === "csharp") &&
        brace === 0
      ) {
        return text.slice(0, i).trim();
      }
      brace++;
      lastToken = "{";
      continue;
    }
    if (ch === "}") {
      brace = Math.max(0, brace - 1);
      if (brace === 0) {
        lastToken = "}";
      }
      continue;
    }
    if (brace === 0 && !/\s/.test(ch)) {
      lastToken = ch;
    }
  }
  if (sawArrow >= 0) {
    return text.slice(0, sawArrow).trim();
  }
  return text.trim();
}

/** Separate an untruncated callable span into `{ signature, docComment, code }`
 *  for `spanTypesInPlay` + Go qualified mining. Keeps Python triple-quoted
 *  docstrings inside `docComment` rather than `signature`/`code` so prose words
 *  are never misread as type annotations. */
function splitSpanForTypeMining(
  lines: readonly string[],
  spanStartLine: number,
  spanEndLine: number,
  defLine: number,
  symbol: string,
  languageId: string,
): { signature: string; docComment: string; code: string } {
  const lang = criticizeLangFor(languageId);
  // Start Python slicing at `defLine` so multi-line decorators containing
  // colons (e.g. `@retry(\n predicate=lambda err: ...\n)`) never capture
  // `fn.headIndex` inside the decorator invocation.
  const sliceStartLine =
    languageId === "python" && defLine >= spanStartLine && defLine <= spanEndLine ? defLine : spanStartLine;
  const fn = lang !== undefined ? sliceFunction(lines, sliceStartLine, spanEndLine, symbol, lang) : undefined;
  if (fn !== undefined && lang !== undefined) {
    if (languageId === "python") {
      let sigEndIdx = fn.headIndex;
      let depth = 0;
      let opened = false;
      let foundHeaderColon = false;
      for (let i = fn.headIndex; i < fn.bodyIndex && i < fn.lines.length; i++) {
        const masked = maskLine(fn.lines[i], lang);
        for (const ch of masked) {
          if (ch === "(" || ch === "[" || ch === "{") {
            depth++;
            if (ch === "(") {
              opened = true;
            }
          } else if (ch === ")" || ch === "]" || ch === "}") {
            depth = Math.max(0, depth - 1);
          } else if (ch === ":" && opened && depth === 0) {
            foundHeaderColon = true;
          }
        }
        sigEndIdx = i;
        if (foundHeaderColon) {
          break;
        }
      }
      const sigRaw = fn.lines.slice(fn.headIndex, sigEndIdx + 1).join("\n");
      const defLineAbsIdx = Math.max(0, fn.startLine - 1 + fn.headIndex);
      const leadingDoc = lines
        .slice(Math.max(0, spanStartLine - 1), defLineAbsIdx)
        .filter((l) => l.trim().startsWith("#"))
        .join("\n");
      const bodyDoc = fn.lines.slice(sigEndIdx + 1, fn.bodyIndex).join("\n");
      const docComment = [leadingDoc, bodyDoc].filter((s) => s.trim().length > 0).join("\n");
      const code = [...fn.lines.slice(fn.headIndex, sigEndIdx + 1), ...fn.lines.slice(fn.bodyIndex)].join("\n");
      return {
        signature: trimSignatureTail(sigRaw, languageId),
        docComment,
        code,
      };
    }

    const docComment = fn.lines.slice(0, fn.headIndex).join("\n");
    const code = fn.lines.slice(fn.headIndex).join("\n");
    return {
      // Pass full `code` rather than `fn.bodyIndex - 1` so multi-line Go inline
      // `struct{}`/`interface{}` and TS `{ ... }` return types are not sliced
      // off before balanced-brace signature scanning runs.
      signature: trimSignatureTail(code, languageId),
      docComment,
      code,
    };
  }

  const spanLines = lines.slice(Math.max(0, spanStartLine - 1), Math.min(lines.length, spanEndLine));
  const headRel = Math.min(Math.max(0, defLine - spanStartLine), Math.max(0, spanLines.length - 1));
  const docComment = spanLines.slice(0, headRel).join("\n");
  const codeLines = spanLines.slice(headRel);
  const code = codeLines.join("\n");
  return {
    signature: trimSignatureTail(code, languageId),
    docComment,
    code,
  };
}

/** Neutralize Rust lexical forms that core `maskNonCode` does not understand
 *  before handing `code` to `spanTypesInPlay`:
 *  - bare lifetime/label sigils (`'a`, `'static`, `'outer:`) -> `" "` so an
 *    odd lifetime never opens an unclosed single-quoted string to EOF;
 *  - raw string literals (`r#"..."#`, `br#"..."#`, `r"C:\"`) -> spaces
 *    (preserving `\n`) so `#` never acts as a line comment, `\"` never escapes
 *    the closing quote, and raw-string prose never leaks fake PascalCase types;
 *  - inner `/*` / `*\/` tokens inside nested Rust block comments -> `"  "` while
 *    keeping the outermost pair intact so `maskNonCode` masks the full comment
 *    and `commentTypesIn` still mines backticked types inside it. */
function neutralizeRustLifetimesForMask(code: string): string {
  if (!code.includes("'") && !code.includes('"') && !code.includes("/*")) {
    return code;
  }
  const out = code.split("");
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = code.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < code.length && depth > 0) {
        if (code[i] === "/" && code[i + 1] === "*") {
          out[i] = " ";
          out[i + 1] = " ";
          depth++;
          i += 2;
        } else if (code[i] === "*" && code[i + 1] === "/") {
          depth--;
          if (depth > 0) {
            out[i] = " ";
            out[i + 1] = " ";
          }
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    if (
      (ch === "r" || ((ch === "b" || ch === "c") && next === "r")) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(code[i - 1]))
    ) {
      const rIdx = ch === "r" ? i : i + 1;
      let hashes = 0;
      let k = rIdx + 1;
      while (code[k] === "#") {
        hashes++;
        k++;
      }
      if (code[k] === '"') {
        const closeDelim = '"' + "#".repeat(hashes);
        const end = code.indexOf(closeDelim, k + 1);
        const stop = end < 0 ? code.length : end + closeDelim.length;
        for (let j = i; j < stop; j++) {
          if (out[j] !== "\n") {
            out[j] = " ";
          }
        }
        i = stop;
        continue;
      }
    }
    if (ch === '"') {
      i++;
      while (i < code.length) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (code[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      const charLit = RUST_CHAR_LITERAL_RE.exec(code.slice(i));
      if (charLit !== null) {
        i += charLit[0].length;
        continue;
      }
      out[i] = " ";
      i++;
      continue;
    }
    i++;
  }
  return out.join("");
}

/** Deterministic type-candidate mining for `c80 pack`: delegates to
 *  `spanTypesInPlay` (`src/core/repairTypes.ts`), and for Go upgrades
 *  cross-package `pkg.Type` references via `goImportedPackageNames` +
 *  `goTypesFromQualifiedUsage` so ambiguous package types resolve cleanly
 *  without double-querying both `"pkg.Type"` and bare `"Type"`. */
export function minePackTypeCandidates(input: {
  languageId: string;
  symbol: string;
  signature: string;
  docComment: string;
  code: string;
  fullText: string;
  /** Optional map of unaliased Go import path -> actual `package` clause
   *  discovered from workspace files (handles directory != package name). */
  goImportPackageByPath?: ReadonlyMap<string, string>;
}): string[] {
  const excludeName = bareCallableName(input.symbol, input.languageId);
  const effectiveCode =
    input.languageId === "rust" ? neutralizeRustLifetimesForMask(input.code) : input.code;
  const baseCandidates = spanTypesInPlay({
    languageId: input.languageId,
    signature: input.signature,
    ...(input.docComment.trim().length > 0 ? { docComment: input.docComment } : {}),
    code: effectiveCode,
    excludeName,
  });

  if (input.languageId === "csharp") {
    const out: string[] = [];
    const seen = new Set<string>();
    const emit = (name: string): void => {
      if (!seen.has(name) && !CS_CLI_STD_TYPE_NAMES.has(name)) {
        seen.add(name);
        out.push(name);
      }
    };
    for (const name of baseCandidates) {
      emit(name);
    }
    for (const name of csTypesFromQualifiedUsage(
      input.signature,
      input.docComment.trim().length > 0 ? input.docComment : undefined,
      input.code,
      input.fullText,
    )) {
      emit(name);
    }
    return out;
  }
  if (input.languageId !== "go") {
    return baseCandidates;
  }

  // Synthesize an effective import block where any unaliased local package
  // whose `package` clause differs from its directory name is declared under
  // its real package name, letting `goImportedPackageNames` and
  // `goTypesFromQualifiedUsage` run their exact shadowing/call gates untouched.
  // Explicit source aliases stay in `importPathByAlias` so aliased lookups pass
  // their full import path, while unaliased imports keep compact `pkg.Type`.
  const importPathByAlias = new Map<string, string>();
  const effectiveImportLines: string[] = [];
  for (const spec of goImportSpecs(input.fullText)) {
    if (spec.alias === "_" || spec.alias === ".") {
      continue;
    }
    if (spec.alias !== undefined) {
      importPathByAlias.set(spec.alias, spec.path);
      effectiveImportLines.push(`import ${spec.alias} "${spec.path}"`);
    } else {
      const discovered = input.goImportPackageByPath?.get(spec.path);
      effectiveImportLines.push(
        discovered !== undefined ? `import ${discovered} "${spec.path}"` : `import "${spec.path}"`,
      );
    }
  }
  const effectiveFullText = effectiveImportLines.join("\n");

  const imports = goImportedPackageNames(effectiveFullText);
  if (imports.size === 0) {
    return baseCandidates;
  }

  // `goTypesFromQualifiedUsage` runs the core non-call `(` and local-shadowing
  // gates and returns the admitted bare type names in first-seen order.
  const admittedQualifiedBare = new Set(
    goTypesFromQualifiedUsage(
      input.signature,
      input.docComment.trim().length > 0 ? input.docComment : undefined,
      input.code,
      effectiveFullText,
    ),
  );

  // Pick a PascalCase probe name absent from the span so we can reuse
  // `goTypesFromQualifiedUsage`'s exact per-qualifier shadowing test without
  // duplicating its regexes.
  let probeName = "C80PackQualifierProbe";
  while (input.signature.includes(probeName) || input.code.includes(probeName)) {
    probeName += "X";
  }
  const unshadowedCache = new Map<string, boolean>();
  const isUnshadowed = (qualifier: string): boolean => {
    const cached = unshadowedCache.get(qualifier);
    if (cached !== undefined) {
      return cached;
    }
    const ok = goTypesFromQualifiedUsage(
      input.signature,
      `${qualifier}.${probeName}`,
      input.code,
      effectiveFullText,
    ).includes(probeName);
    unshadowedCache.set(qualifier, ok);
    return ok;
  };

  const maskedSig = maskNonCode(input.signature);
  const maskedCode = maskNonCode(input.code);
  const qualifiedByBare = new Map<string, string[]>();
  const shadowedBareNames = new Set<string>();
  const allQualified: string[] = [];
  const seenQualified = new Set<string>();

  const scanQualified = (text: string): void => {
    for (const m of text.matchAll(GO_QUALIFIED_USAGE_RE)) {
      const [whole, qualifier, name] = m;
      if (text[(m.index ?? 0) + whole.length] === "(") {
        continue;
      }
      if (!imports.has(qualifier) || GO_STD_TYPE_NAMES.has(name)) {
        continue;
      }
      if (!isUnshadowed(qualifier)) {
        shadowedBareNames.add(name);
        continue;
      }
      if (!admittedQualifiedBare.has(name)) {
        continue;
      }
      const effectiveQual = importPathByAlias.get(qualifier) ?? qualifier;
      const qualified = `${effectiveQual}.${name}`;
      if (!seenQualified.has(qualified)) {
        seenQualified.add(qualified);
        allQualified.push(qualified);
      }
      let list = qualifiedByBare.get(name);
      if (list === undefined) {
        list = [];
        qualifiedByBare.set(name, list);
      }
      if (!list.includes(qualified)) {
        list.push(qualified);
      }
    }
  };
  scanQualified(maskedSig);
  scanQualified(input.docComment);
  scanQualified(maskedCode);

  const combinedMasked = `${maskedSig}\n${maskedCode}`;
  const hasBareUsage = (bareName: string): boolean =>
    new RegExp(`(?<!\\.)\\b${escapeRegExp(bareName)}\\b`).test(combinedMasked);

  const out: string[] = [];
  const seenOut = new Set<string>();
  const emit = (candidate: string): void => {
    if (!seenOut.has(candidate)) {
      seenOut.add(candidate);
      out.push(candidate);
    }
  };

  for (const name of baseCandidates) {
    const quals = qualifiedByBare.get(name);
    if (quals !== undefined && quals.length > 0) {
      for (const q of quals) {
        emit(q);
      }
      if (hasBareUsage(name)) {
        emit(name);
      }
    } else if (shadowedBareNames.has(name) && !hasBareUsage(name)) {
      // Name appeared only as a member of a locally-shadowed Go import identifier.
      continue;
    } else {
      emit(name);
    }
  }
  for (const q of allQualified) {
    emit(q);
  }
  return out;
}

/** Rebuild `shape.block` after filtering already-emitted transitive defs,
 *  preserving any leading `Methods of \`Type\`:` block prepended by `shapeCore`. */
function rebuildDedupedBlock(
  shape: ShapeResult,
  keptDefs: ReadonlyArray<{ name: string; def: string }>,
): string {
  if (keptDefs.length === shape.defs.length) {
    return shape.block;
  }
  const keptDefsBlock = keptDefs.map((d) => d.def).join("\n\n");
  const origDefsBlock = shape.defs.map((d) => d.def).join("\n\n");
  if (origDefsBlock.length > 0 && shape.block.endsWith(origDefsBlock)) {
    const prefix = shape.block.slice(0, shape.block.length - origDefsBlock.length).trimEnd();
    return [prefix, keptDefsBlock].filter((p) => p.length > 0).join("\n\n");
  }
  return keptDefsBlock;
}

function reachEntryChars(entry: ReachEntry, workspaceRoot: string): number {
  return Buffer.byteLength(
    `  ${displayPath(entry.file, workspaceRoot)}:${entry.line}  ${entry.name}  | ${entry.signature}`,
    "utf8",
  );
}

function callerEntryChars(entry: CallerEntry, workspaceRoot: string): number {
  const base = `  ${displayPath(entry.file, workspaceRoot)}:${entry.line}  ${entry.name}`;
  return Buffer.byteLength(entry.snippet !== undefined ? `${base}  | ${entry.snippet}` : base, "utf8");
}

function usageWindowChars(win: UsageWindowEntry, workspaceRoot: string): number {
  return Buffer.byteLength(`${displayPath(win.file, workspaceRoot)}:${win.startLine}-${win.endLine}\n${win.text}`, "utf8");
}

/** Pick the 0-based line index inside `win.text` anchoring the actual call site
 *  so trimming under tight `--budget` never amputates the call site in favor of
 *  leading context lines. Prefers the earliest `CallerEntry` in the same file
 *  within `win.startLine..win.endLine`, falling back to a word-boundary match on
 *  the target leaf name or `Math.min(usageContext, lines.length - 1)`. */
export function resolveUsageWindowAnchorIndex(
  win: UsageWindowEntry,
  callers: readonly CallerEntry[],
  targetLeaf: string,
  usageContext: number,
): number {
  const lines = win.text.split("\n");
  if (lines.length <= 1) {
    return 0;
  }
  const winFile = canonicalRoot(win.file);
  let earliestLine: number | undefined;
  for (const entry of callers) {
    if (entry.line < win.startLine || entry.line > win.endLine) {
      continue;
    }
    if (canonicalRoot(entry.file) !== winFile) {
      continue;
    }
    if (earliestLine === undefined || entry.line < earliestLine) {
      earliestLine = entry.line;
    }
  }
  if (earliestLine !== undefined) {
    return Math.max(0, Math.min(lines.length - 1, earliestLine - win.startLine));
  }
  const leaf = targetLeaf.trim();
  if (leaf.length > 0) {
    const leftB = /^\w/.test(leaf) ? "\\b" : "";
    const rightB = /\w$/.test(leaf) ? "\\b" : "";
    const leafRe = new RegExp(`${leftB}${escapeRegExp(leaf)}${rightB}`);
    for (let i = 0; i < lines.length; i++) {
      if (leafRe.test(lines[i])) {
        return i;
      }
    }
  }
  return Math.max(0, Math.min(Math.max(0, Math.trunc(usageContext)), lines.length - 1));
}

export function trimUsageWindowToTokens(
  win: UsageWindowEntry,
  maxTokens: number,
  workspaceRoot: string,
  anchorIdx = 0,
): { window: UsageWindowEntry; cost: number } | undefined {
  if (!(maxTokens > 0)) {
    return undefined;
  }
  const lines = win.text.split("\n");
  if (lines.length === 0) {
    return undefined;
  }
  const safeAnchor = Number.isFinite(anchorIdx) ? Math.trunc(anchorIdx) : 0;
  const clampedAnchor = Math.max(0, Math.min(lines.length - 1, safeAnchor));
  const buildCandidate = (startIdx: number, endIdx: number): { window: UsageWindowEntry; cost: number } => {
    const candidate: UsageWindowEntry = {
      ...win,
      startLine: win.startLine + startIdx,
      endLine: win.startLine + endIdx,
      text: lines.slice(startIdx, endIdx + 1).join("\n"),
    };
    return {
      window: candidate,
      cost: estimatePackTokens(usageWindowChars(candidate, workspaceRoot)),
    };
  };

  // Every trimmed window must retain the anchored call-site line itself.
  const anchorOnly = buildCandidate(clampedAnchor, clampedAnchor);
  if (anchorOnly.cost > maxTokens) {
    return undefined;
  }

  // Expand forward through multi-line call arguments before spending remaining
  // budget on preceding context lines so the call itself is not amputated.
  let bestEnd = clampedAnchor;
  let best = anchorOnly;
  for (let endIdx = clampedAnchor + 1; endIdx < lines.length; endIdx++) {
    const cand = buildCandidate(clampedAnchor, endIdx);
    if (cand.cost > maxTokens) {
      break;
    }
    bestEnd = endIdx;
    best = cand;
  }

  for (let startIdx = clampedAnchor - 1; startIdx >= 0; startIdx--) {
    const cand = buildCandidate(startIdx, bestEnd);
    if (cand.cost > maxTokens) {
      break;
    }
    best = cand;
  }

  return best;
}

/** Execute the full `c80 pack` pipeline against a ready extractor handle.
 *  Callers in `c80d` must run `ensureOpen` (under `pool.withWrite`) and
 *  `disk.sync` BEFORE acquiring `pool.withRead`, and hold `pool.withRead`
 *  across this entire call. */
export async function packWithExtractor(
  handle: PackHandle,
  params: PackParams,
): Promise<PackOutcomeData> {
  const file = canonicalRoot(params.file);
  const workspaceRoot = canonicalRoot(params.workspaceRoot);
  const projectRoot = canonicalRoot(params.projectRoot);
  const budget = Number.isInteger(params.budget) && params.budget >= 0 ? params.budget : DEFAULT_PACK_BUDGET;
  const maxTypes = Number.isInteger(params.maxTypes) && params.maxTypes >= 0 ? params.maxTypes : DEFAULT_PACK_MAX_TYPES;
  const maxLines = Number.isInteger(params.maxLines) && params.maxLines >= 0 ? params.maxLines : DEFAULT_PACK_MAX_LINES;
  const maxCallers =
    Number.isInteger(params.maxCallers) && params.maxCallers >= 1 ? params.maxCallers : DEFAULT_PACK_MAX_CALLERS;

  let rawText: string;
  try {
    rawText = fs.readFileSync(file, "utf8");
  } catch {
    return { status: "not-found", message: `file not found: ${params.file}` };
  }
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = splitNormalizedLines(rawText);
  const explicitContext =
    params.context !== undefined &&
    Number.isInteger(params.context) &&
    params.context >= MIN_CONTEXT_LINES &&
    params.context <= MAX_CONTEXT_LINES
      ? params.context
      : undefined;
  const bodyContext = explicitContext ?? 0;
  const usageContext = explicitContext ?? DEFAULT_USAGE_CONTEXT;

  // 1. Target resolution & `body` (priority #1: always included whole, bounded only by --max-lines).
  const resolved = await resolveCallableTarget(handle, file, params.target, "lsp", params.languageId, {
    noTests: params.noTests === true,
    workspaceRoot,
  });
  if (resolved.status !== "ok") {
    return resolved;
  }
  const target = resolved.target;

  const fullSlice = computeSymbolBodySpan(lines, {
    symbol: target.symbol,
    defLine: target.defLine,
    rangeStartLine: target.rangeStartLine,
    rangeEndLine: target.rangeEndLine,
    isCallable: true,
    languageId: params.languageId,
    noDoc: false,
    maxLines: 0,
  });
  const baseStartLine = fullSlice.startLine;
  const bodyTruncated = maxLines > 0 && fullSlice.totalSymbolLines > maxLines;
  const baseEndLine = bodyTruncated ? baseStartLine + maxLines - 1 : fullSlice.endLine;
  const bodyStartLine =
    bodyContext > 0 && lines.length > 0 ? Math.max(1, baseStartLine - bodyContext) : baseStartLine;
  const bodyEndLine =
    !bodyTruncated && bodyContext > 0 && lines.length > 0
      ? Math.min(lines.length, baseEndLine + bodyContext)
      : baseEndLine;
  const bodyText =
    bodyContext > 0 || bodyTruncated ? lines.slice(bodyStartLine - 1, bodyEndLine).join("\n") : fullSlice.body;

  let body: BodyResult = {
    symbol: target.symbol,
    kind: target.kind ?? "function",
    file,
    languageId: params.languageId,
    startLine: bodyStartLine,
    endLine: bodyEndLine,
    ...(bodyContext > 0 ? { symbolStartLine: baseStartLine, symbolEndLine: baseEndLine } : {}),
    defLine: fullSlice.defLine,
    totalSymbolLines: fullSlice.totalSymbolLines,
    truncated: bodyTruncated,
    body: bodyText,
  };

  // When `--usages` is explicitly requested (and `--no-callers` is not set),
  // reserve a protected token floor for `callers` + `usages` ahead of `shapes`
  // and `reach` so giant transitive types can never starve usage windows.
  const reserveUsages = budget > 0 && params.usages && !params.noCallers;
  const shellCapActive = budget > 0 && (budget <= DEFAULT_PACK_BUDGET || (reserveUsages && budget <= 4_000));
  const effectiveBudget = shellCapActive ? Math.min(budget, Math.floor(PACK_SHELL_SAFE_BYTES / 4)) : budget;

  let budgetTruncated = false;
  if (shellCapActive) {
    const shellBodyMaxBytes = reserveUsages
      ? Math.floor(PACK_SHELL_SAFE_BYTES * 0.62)
      : PACK_SHELL_SAFE_BYTES - 512;
    if (Buffer.byteLength(formatBodyText(body, workspaceRoot), "utf8") > shellBodyMaxBytes) {
      const shownPath = displayPath(file, workspaceRoot);
      const footerAllowance = 220 + Buffer.byteLength(shownPath, "utf8");
      const bodyBudgetTokens = Math.max(1, Math.floor((shellBodyMaxBytes - footerAllowance) / 4));
      const cappedBody = applyBodyBudget(body, bodyBudgetTokens, { headerPath: shownPath });
      if (cappedBody !== body) {
        body = cappedBody;
        budgetTruncated = true;
      }
    }
  }

  let usedTokens = estimatePackTokens(Buffer.byteLength(body.body, "utf8"));
  const dropped: PackDroppedItem[] = [];

  // 2. Opt-in top-of-file `imports` (priority #2: immediately after `body`, dropped whole if over budget).
  // Account for actual formatted `=== body ===` bytes and shell headroom when
  // shell-capping or reserving `--usages` so giant imports cannot consume the
  // callers/usages budget only to be evicted later by the shell byte cap.
  let imports: ImportsSlice | undefined;
  if (params.withImports === true) {
    const extracted = extractFileImports(rawText, params.languageId);
    if (extracted !== undefined) {
      const importsBlock = `--- imports (${displayPath(file, workspaceRoot)}:${extracted.startLine}-${extracted.endLine}) ---\n${extracted.text}`;
      const importsBytes = Buffer.byteLength(importsBlock, "utf8");
      const importsTokens = estimatePackTokens(importsBytes);
      const formattedBodyBytes =
        shellCapActive || (reserveUsages && effectiveBudget > 0)
          ? Buffer.byteLength(`=== body ===\n${formatBodyText(body, workspaceRoot)}`, "utf8")
          : 0;
      const shellReserveBytes = reserveUsages ? 1_024 : 256;
      const exceedsBudget =
        (effectiveBudget > 0 && usedTokens + importsTokens > effectiveBudget) ||
        (shellCapActive && formattedBodyBytes + 2 + importsBytes + shellReserveBytes > PACK_SHELL_SAFE_BYTES) ||
        (reserveUsages && effectiveBudget > 0 && estimatePackTokens(formattedBodyBytes) + importsTokens > effectiveBudget);
      if (exceedsBudget) {
        dropped.push({ section: "imports", cause: "budget" });
        budgetTruncated = true;
      } else {
        imports = extracted;
        usedTokens += importsTokens;
      }
    }
  }

  // 3. Deterministic type mining & `shapes` (priority #3; skipped with 0 shape calls when --no-shapes).
  const remainingAfterBodyImports = effectiveBudget > 0 ? Math.max(0, effectiveBudget - usedTokens) : 0;
  const usagesReserve = reserveUsages ? computePackUsagesReserve(remainingAfterBodyImports) : 0;
  const shapesAndReachCeiling = effectiveBudget > 0 ? Math.max(usedTokens, effectiveBudget - usagesReserve) : 0;

  let shapes: ShapeResult[] | undefined;
  if (!params.noShapes) {
    shapes = [];
    const parts = splitSpanForTypeMining(
      lines,
      fullSlice.startLine,
      fullSlice.endLine,
      fullSlice.defLine,
      target.symbol,
      params.languageId,
    );
    const goImportPackageByPath =
      params.languageId === "go" ? discoverLocalGoPackageClauses(file, projectRoot, normalized) : undefined;
    const allCandidates = minePackTypeCandidates({
      languageId: params.languageId,
      symbol: target.symbol,
      signature: parts.signature,
      docComment: parts.docComment,
      code: parts.code,
      fullText: normalized,
      ...(goImportPackageByPath !== undefined ? { goImportPackageByPath } : {}),
    });

    const candidatesToResolve =
      maxTypes > 0 && allCandidates.length > maxTypes ? allCandidates.slice(0, maxTypes) : allCandidates;
    const maxTypesOverflow = maxTypes > 0 && allCandidates.length > maxTypes ? allCandidates.slice(maxTypes) : [];

    // Fallback map for unaliased Go imports (`import "example.com/mod/v1/cfg"`
    // -> `cfg => "example.com/mod/v1/cfg"`, honoring discovered `package`
    // clauses when directory != package name) used only when compact `cfg.Type`
    // collides with another `package cfg` in the module.
    const unaliasedGoImportPathByPkg = new Map<string, string>();
    if (params.languageId === "go") {
      for (const spec of goImportSpecs(normalized)) {
        if (spec.alias === undefined) {
          const pkg = goImportPackageByPath?.get(spec.path) ?? defaultGoImportName(spec.path);
          if (!unaliasedGoImportPathByPkg.has(pkg)) {
            unaliasedGoImportPathByPkg.set(pkg, spec.path);
          }
        }
      }
    }

    // Track committed candidates (never transitive def names, which may come
    // from another file/package and must not shadow a local parameter type),
    // root identities (location + block), transitive def signatures, and all
    // emitted def signatures separately.
    const seenCandidateNames = new Set<string>();
    const seenRootKeys = new Set<string>();
    const seenTransitiveDefSigs = new Set<string>();
    const seenDefSignatures = new Set<string>();

    for (const candidateName of candidatesToResolve) {
      const isQualifiedGo = params.languageId === "go" && candidateName.includes(".");
      const bareCandidate = isQualifiedGo ? parseGoQualifiedTypeName(candidateName).bareName : candidateName;

      if (seenCandidateNames.has(candidateName)) {
        continue;
      }

      if (effectiveBudget > 0 && usedTokens >= shapesAndReachCeiling) {
        dropped.push({ section: "shape", name: candidateName, cause: "budget" });
        budgetTruncated = true;
        continue;
      }

      if (typeof handle.shape !== "function") {
        dropped.push({ section: "shape", name: candidateName, cause: "not-found" });
        continue;
      }

      // Under `--usages`, cap each `handle.shape` call to the remaining shapes
      // share (`min(DEFAULT_SHAPE_BUDGET, shapesRemaining)`) so giant transitive
      // types trim to root fields instead of overflowing or starving usages.
      // Without `--usages`, render at `DEFAULT_SHAPE_BUDGET` and enforce
      // whole-item pack admission below.
      const shapesRemaining = effectiveBudget > 0 ? Math.max(0, shapesAndReachCeiling - usedTokens) : DEFAULT_SHAPE_BUDGET;
      const shapeCallBudget = reserveUsages
        ? Math.max(1, Math.min(DEFAULT_SHAPE_BUDGET, shapesRemaining))
        : DEFAULT_SHAPE_BUDGET;
      let outcome: ShapeOutcomeData;
      try {
        outcome = await handle.shape({
          typeName: candidateName,
          languageId: params.languageId,
          targetFile: file,
          budget: shapeCallBudget,
          projectRoot,
          workspaceRoot,
        });
      } catch {
        outcome = { status: "not-found" };
      }

      if (outcome.status === "ambiguous" && isQualifiedGo) {
        const parsedGo = parseGoQualifiedTypeName(candidateName);
        if (parsedGo.qualifier !== undefined && !parsedGo.qualifier.includes("/")) {
          const importPath = unaliasedGoImportPathByPkg.get(parsedGo.qualifier);
          if (importPath !== undefined && importPath !== parsedGo.qualifier) {
            try {
              const retry = await handle.shape({
                typeName: `${importPath}.${parsedGo.bareName}`,
                languageId: params.languageId,
                targetFile: file,
                budget: shapeCallBudget,
                projectRoot,
                workspaceRoot,
              });
              outcome =
                retry.status === "ok"
                  ? { status: "ok", shape: { ...retry.shape, typeName: candidateName } }
                  : retry;
            } catch {
              outcome = { status: "not-found" };
            }
          }
        }
      }

      if (outcome.status === "ambiguous") {
        dropped.push({ section: "shape", name: candidateName, cause: "ambiguous" });
        continue;
      }
      if (outcome.status === "not-found") {
        dropped.push({ section: "shape", name: candidateName, cause: "not-found" });
        continue;
      }

      const shape = outcome.shape;
      // Identity key for a candidate's own root definition: includes location
      // and rendered block so distinct root types with byte-identical struct
      // fields (`alpha.Meta` vs `beta.Meta` vs local `main.Meta`, carrying
      // distinct `definedIn` and receiver methods) never collide, while a
      // method-less candidate already emitted verbatim as a transitive def
      // (`alpha.Holder` -> `alpha.Shared`) still deduplicates cleanly.
      const rootKeyFor = (d: { name: string; def: string }): string =>
        `${shape.definedIn ?? ""}\u0000${shape.definedLine ?? ""}\u0000${d.name}\u0000${d.def}\u0000${shape.block}`;
      const origDefsBlock = shape.defs.map((d) => d.def).join("\n\n");
      const hasExtraBlockPrefix =
        origDefsBlock.length > 0 &&
        shape.block.endsWith(origDefsBlock) &&
        shape.block.slice(0, shape.block.length - origDefsBlock.length).trim().length > 0;
      let dedupedShape: ShapeResult;
      if (shape.defs.length > 0) {
        const keptDefs = shape.defs.filter((d) => {
          const sigKey = `${d.name}\u0000${d.def}`;
          if (d.name === bareCandidate) {
            if (seenRootKeys.has(rootKeyFor(d))) {
              return false;
            }
            if (!hasExtraBlockPrefix && seenTransitiveDefSigs.has(sigKey)) {
              return false;
            }
            return true;
          }
          return !seenDefSignatures.has(sigKey);
        });
        if (keptDefs.length === 0) {
          // Every definition in this shape was already emitted by an earlier shape.
          continue;
        }
        const block = rebuildDedupedBlock(shape, keptDefs);
        dedupedShape = keptDefs.length === shape.defs.length ? shape : { ...shape, defs: keptDefs, block };
      } else {
        if (shape.block.trim().length === 0) {
          dropped.push({ section: "shape", name: candidateName, cause: "not-found" });
          continue;
        }
        dedupedShape = shape;
      }

      const shapeTokens = estimatePackTokens(Buffer.byteLength(dedupedShape.block, "utf8"));
      if (effectiveBudget > 0 && usedTokens + shapeTokens > shapesAndReachCeiling) {
        dropped.push({ section: "shape", name: candidateName, cause: "budget" });
        budgetTruncated = true;
        continue;
      }

      // Commit seen defs ONLY after the shape fits the pack budget.
      seenCandidateNames.add(candidateName);
      for (const d of dedupedShape.defs) {
        const sigKey = `${d.name}\u0000${d.def}`;
        if (d.name === bareCandidate) {
          seenRootKeys.add(rootKeyFor(d));
        } else {
          seenTransitiveDefSigs.add(sigKey);
        }
        seenDefSignatures.add(sigKey);
      }
      usedTokens += shapeTokens;
      shapes.push(dedupedShape);
    }

    for (const overflowName of maxTypesOverflow) {
      dropped.push({ section: "shape", name: overflowName, cause: "max-types" });
    }
  }

  // 3. `reach`, `callers`, and opt-in `usages` (priorities #3, #4, #5).
  // Skipped completely (ZERO `handle.callers` calls) when both are disabled.
  let reach: ReachEntry[] | undefined;
  let callersSummary: PackCallersSummary | undefined;

  if (!params.noReach || !params.noCallers) {
    if (typeof handle.callers !== "function") {
      if (!params.noReach) {
        reach = [];
      }
      if (!params.noCallers) {
        callersSummary = {
          blastCount: 0,
          provenZero: false,
          unverifiedReason: "callers pipeline unavailable",
          truncated: false,
          entries: [],
          ...(params.usages ? { usages: [] } : {}),
        };
      }
    } else {
      const callersOutcome = await handle.callers({
        file,
        languageId: params.languageId,
        projectRoot,
        workspaceRoot,
        target: params.target,
        usages: params.usages && !params.noCallers,
        ...(params.usages && !params.noCallers ? { context: usageContext } : {}),
        reach: !params.noReach,
        maxCallers,
        budget: 0,
        ...(params.noTests === true ? { noTests: true } : {}),
        skipCallers: params.noCallers,
        ...(params.restoreHealth !== undefined ? { restoreHealth: params.restoreHealth } : {}),
      });

      if (callersOutcome.status !== "ok") {
        return callersOutcome;
      }

      const callersData = callersOutcome.result;

      // Priority #3: `reach` entries (whole items in order).
      if (!params.noReach) {
        reach = [];
        for (const rawEntry of callersData.reach ?? []) {
          const entry =
            params.languageId === "csharp"
              ? { ...rawEntry, signature: trimSignatureTail(rawEntry.signature, "csharp") }
              : rawEntry;
          const cost = estimatePackTokens(reachEntryChars(entry, workspaceRoot));
          if (effectiveBudget > 0 && usedTokens + cost > shapesAndReachCeiling) {
            dropped.push({ section: "reach", name: entry.name, cause: "budget" });
            budgetTruncated = true;
            continue;
          }
          usedTokens += cost;
          reach.push(entry);
        }
      }

      // Priority #4: `callers` entries (whole items in order, preserving honest blastCount & provenZero).
      if (!params.noCallers) {
        const rawUsages = params.usages ? (callersData.usages ?? []) : [];
        const postShapesRemaining = effectiveBudget > 0 ? Math.max(0, effectiveBudget - usedTokens) : 0;
        const firstCallerCost =
          callersData.callers.length > 0
            ? estimatePackTokens(callerEntryChars(callersData.callers[0], workspaceRoot))
            : 0;
        const targetLeaf = bareCallableName(target.symbol, params.languageId);
        const firstUsageCost =
          rawUsages.length > 0 ? estimatePackTokens(usageWindowChars(rawUsages[0], workspaceRoot)) : 0;
        const firstUsageLines = rawUsages.length > 0 ? rawUsages[0].text.split("\n") : [];
        const firstUsageAnchor =
          rawUsages.length > 0
            ? resolveUsageWindowAnchorIndex(rawUsages[0], callersData.callers, targetLeaf, usageContext)
            : 0;
        const minFirstUsageCost =
          rawUsages.length > 0 && firstUsageLines.length > 1
            ? estimatePackTokens(
                usageWindowChars(
                  {
                    ...rawUsages[0],
                    startLine: rawUsages[0].startLine + firstUsageAnchor,
                    endLine: rawUsages[0].startLine + firstUsageAnchor,
                    text: firstUsageLines[firstUsageAnchor] ?? firstUsageLines[0] ?? "",
                  },
                  workspaceRoot,
                ),
              )
            : firstUsageCost;
        let callersCeiling = effectiveBudget;
        if (
          reserveUsages &&
          rawUsages.length > 0 &&
          effectiveBudget > 0 &&
          postShapesRemaining >= firstCallerCost + minFirstUsageCost
        ) {
          const desiredUsageFloor =
            postShapesRemaining >= firstCallerCost + firstUsageCost ? firstUsageCost : minFirstUsageCost;
          const usagesSubReserve = Math.min(
            postShapesRemaining - firstCallerCost,
            Math.max(desiredUsageFloor, Math.floor(postShapesRemaining * 0.55)),
          );
          callersCeiling = Math.max(usedTokens, effectiveBudget - usagesSubReserve);
        }

        const keptCallers: CallerEntry[] = [];
        let callersDroppedByBudget = 0;
        for (const entry of callersData.callers) {
          const cost = estimatePackTokens(callerEntryChars(entry, workspaceRoot));
          if (effectiveBudget > 0 && usedTokens + cost > callersCeiling) {
            callersDroppedByBudget = callersData.callers.length - keptCallers.length;
            break;
          }
          usedTokens += cost;
          keptCallers.push(entry);
        }

        const callersTruncatedBase = callersData.truncated || callersDroppedByBudget > 0;
        if (callersDroppedByBudget > 0) {
          budgetTruncated = true;
          dropped.push({ section: "callers", cause: "budget" });
        } else if (callersData.truncated) {
          dropped.push({ section: "callers", cause: "truncated" });
        }

        // Account for inactive `#[cfg(feature)]` candidates under `--budget`
        // while preserving `provenZero: false` and `unverifiedReason` honesty.
        const rawInactive = callersData.inactiveCfgCandidates ?? [];
        const keptInactive: InactiveCfgCandidate[] = [];
        let inactiveDroppedByBudget = 0;
        if (rawInactive.length > 0) {
          const headerCost = estimatePackTokens(56);
          for (const cand of rawInactive) {
            const candCost =
              estimatePackTokens(estimateInactiveCandidateBytes(cand, workspaceRoot)) +
              (keptInactive.length === 0 ? headerCost : 0);
            if (effectiveBudget > 0 && usedTokens + candCost > callersCeiling) {
              inactiveDroppedByBudget = rawInactive.length - keptInactive.length;
              break;
            }
            usedTokens += candCost;
            keptInactive.push(cand);
          }
          if (inactiveDroppedByBudget > 0) {
            budgetTruncated = true;
            dropped.push({ section: "callers", name: "inactiveCfgCandidates", cause: "budget" });
          }
        }
        const callersTruncated = callersTruncatedBase || inactiveDroppedByBudget > 0;

        // Priority #5: opt-in workspace-only `usages` windows.
        // Preserve the callers-over-usages cutoff when zero callers fit, while
        // letting explicit `--usages` spend its protected sub-slice whenever
        // at least one caller (or zero workspace callers) landed.
        let keptUsages: UsageWindowEntry[] | undefined;
        if (params.usages) {
          keptUsages = [];
          const callersStarved =
            (callersDroppedByBudget > 0 && keptCallers.length === 0) ||
            (!reserveUsages && (callersDroppedByBudget > 0 || inactiveDroppedByBudget > 0));
          if (callersStarved) {
            if (rawUsages.length > 0) {
              budgetTruncated = true;
              dropped.push({ section: "usages", cause: "budget" });
            }
          } else {
            let usagesDroppedByBudget = 0;
            for (const win of rawUsages) {
              const cost = estimatePackTokens(usageWindowChars(win, workspaceRoot));
              if (effectiveBudget > 0 && usedTokens + cost > effectiveBudget) {
                if (reserveUsages && keptUsages.length === 0) {
                  const availTokens = Math.max(0, effectiveBudget - usedTokens);
                  const anchorIdx =
                    win === rawUsages[0]
                      ? firstUsageAnchor
                      : resolveUsageWindowAnchorIndex(win, callersData.callers, targetLeaf, usageContext);
                  const trimmed = trimUsageWindowToTokens(win, availTokens, workspaceRoot, anchorIdx);
                  if (trimmed !== undefined) {
                    usedTokens += trimmed.cost;
                    keptUsages.push(trimmed.window);
                    usagesDroppedByBudget = Math.max(1, rawUsages.length - 1);
                    break;
                  }
                }
                usagesDroppedByBudget = rawUsages.length - keptUsages.length;
                break;
              }
              usedTokens += cost;
              keptUsages.push(win);
            }
            if (usagesDroppedByBudget > 0) {
              budgetTruncated = true;
              dropped.push({ section: "usages", cause: "budget" });
            }
          }
        }

        let summaryUnverifiedReason = callersData.unverifiedReason;
        if (inactiveDroppedByBudget > 0) {
          const budgetNote = `${inactiveDroppedByBudget} inactive #[cfg(feature)] candidate(s) omitted by --budget`;
          summaryUnverifiedReason =
            summaryUnverifiedReason !== undefined
              ? `${summaryUnverifiedReason}; ${budgetNote}`
              : budgetNote;
        }

        callersSummary = {
          blastCount: callersData.blastCount,
          provenZero: callersDroppedByBudget > 0 || inactiveDroppedByBudget > 0 ? false : callersData.provenZero,
          ...(summaryUnverifiedReason !== undefined ? { unverifiedReason: summaryUnverifiedReason } : {}),
          truncated: callersTruncated,
          ...(callersData.filteredTestCount !== undefined && callersData.filteredTestCount > 0
            ? { filteredTestCount: callersData.filteredTestCount }
            : {}),
          entries: keptCallers,
          ...(keptInactive.length > 0 ? { inactiveCfgCandidates: keptInactive } : {}),
          ...(keptUsages !== undefined ? { usages: keptUsages } : {}),
        };
      }
    }
  }

  const assembled: PackResult = {
    symbol: target.symbol,
    file,
    languageId: params.languageId,
    body,
    ...(imports !== undefined ? { imports } : {}),
    ...(shapes !== undefined ? { shapes } : {}),
    ...(reach !== undefined ? { reach } : {}),
    ...(callersSummary !== undefined ? { callers: callersSummary } : {}),
    budget: {
      limitTokens: budget > 0 ? budget : null,
      usedTokens,
      truncated: budgetTruncated,
      dropped,
    },
  };

  const finalResult = shellCapActive
    ? enforcePackShellByteCap(assembled, workspaceRoot, PACK_SHELL_SAFE_BYTES)
    : assembled;

  return {
    status: "ok",
    result: finalResult,
  };
}

function formatPackShape(shape: ShapeResult, workspaceRoot: string): string {
  const loc =
    shape.definedIn !== undefined
      ? shape.definedLine !== undefined
        ? `${displayPath(shape.definedIn, workspaceRoot)}:${shape.definedLine}`
        : displayPath(shape.definedIn, workspaceRoot)
      : "?";
  return [
    `${shape.typeName} (${shape.languageId}) in ${loc}`,
    ...(shape.importLine !== undefined ? [`import: ${shape.importLine}`] : []),
    shape.block.trimEnd(),
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

/** Format a resolved `PackResult` into section-delimited scannable text. Shared
 *  by `commands/pack.ts` and `enforcePackShellByteCap` so byte capping measures
 *  the exact emitted output. */
export function formatPackText(result: PackResult, workspaceRoot: string): string {
  const sections: string[] = [];

  sections.push(`=== body ===\n${formatBodyText(result.body, workspaceRoot)}`);

  if (result.imports !== undefined) {
    sections.push(
      `--- imports (${displayPath(result.file, workspaceRoot)}:${result.imports.startLine}-${result.imports.endLine}) ---\n${result.imports.text}`,
    );
  }

  if (result.shapes !== undefined) {
    const body =
      result.shapes.length === 0
        ? "  (none)"
        : result.shapes.map((s) => formatPackShape(s, workspaceRoot)).join("\n\n");
    sections.push(`=== shapes ===\n${body}`);
  }

  if (result.reach !== undefined) {
    const body =
      result.reach.length === 0
        ? "  (none)"
        : result.reach
            .map((r) => `  ${displayPath(r.file, workspaceRoot)}:${r.line}  ${r.name}  | ${r.signature}`)
            .join("\n");
    sections.push(`=== reach ===\n${body}`);
  }

  if (result.callers !== undefined) {
    const c = result.callers;
    const lines: string[] = [];
    if (c.entries.length === 0 && c.provenZero) {
      lines.push("0 callers (provenZero)");
    } else if (c.entries.length === 0 && !c.truncated && c.blastCount === 0) {
      const baseReason = c.unverifiedReason ?? "unknown";
      const extraTestNote =
        c.filteredTestCount !== undefined && c.filteredTestCount > 0 && !baseReason.includes("--no-tests")
          ? `; ${c.filteredTestCount} ${c.filteredTestCount === 1 ? "test caller" : "test callers"} excluded by --no-tests`
          : "";
      lines.push(`0 callers (unverified: ${baseReason}${extraTestNote})`);
    } else {
      const unit = c.blastCount === 1 ? "caller" : "callers";
      const suffixParts: string[] = [];
      if (c.filteredTestCount !== undefined && c.filteredTestCount > 0) {
        const testUnit = c.filteredTestCount === 1 ? "test caller" : "test callers";
        suffixParts.push(`${c.filteredTestCount} ${testUnit} excluded by --no-tests`);
      }
      if (c.truncated) {
        suffixParts.push("truncated");
      }
      if (c.unverifiedReason !== undefined && c.unverifiedReason.length > 0) {
        suffixParts.push(`unverified: ${c.unverifiedReason}`);
      }
      const suffix = suffixParts.length > 0 ? ` (${suffixParts.join("; ")})` : "";
      lines.push(`${c.blastCount} ${unit}${suffix}`);
      for (const entry of c.entries) {
        const loc = `${displayPath(entry.file, workspaceRoot)}:${entry.line}`;
        lines.push(entry.snippet !== undefined ? `  ${loc}  ${entry.name}  | ${entry.snippet}` : `  ${loc}  ${entry.name}`);
      }
    }
    const inactiveLines = formatInactiveCfgCandidatesLines(c.inactiveCfgCandidates, workspaceRoot);
    if (inactiveLines.length > 0) {
      lines.push(...inactiveLines);
    }
    sections.push(`=== callers ===\n${lines.join("\n")}`);

    if (c.usages !== undefined) {
      const body =
        c.usages.length === 0
          ? "  (none)"
          : c.usages
              .map((u) => `${displayPath(u.file, workspaceRoot)}:${u.startLine}-${u.endLine}\n${u.text}`)
              .join("\n");
      sections.push(`=== usages ===\n${body}`);
    }
  }

  const budgetBase =
    result.budget.limitTokens === null
      ? `budget: ${result.budget.usedTokens} tokens (unlimited)`
      : `budget: ${result.budget.usedTokens}/${result.budget.limitTokens} tokens`;
  const droppedSuffix =
    result.budget.dropped.length > 0
      ? ` (dropped: ${result.budget.dropped
          .map((d) => (d.name !== undefined ? `${d.section}:${d.name}(${d.cause})` : `${d.section}(${d.cause})`))
          .join(", ")})`
      : "";
  sections.push(`${budgetBase}${droppedSuffix}`);

  return sections.join("\n\n");
}

/** Enforce a serialized UTF-8 byte ceiling (`PACK_SHELL_SAFE_BYTES = 9500`) on
 *  budgeted `c80 pack` results by dropping trailing optional `shapes`, then
 *  `reach`, then trailing `usages` windows whole — keeping at least 1 usage
 *  window whenever `body + imports + callers + 1 usage` fits — and recording
 *  every drop in `budget.dropped` with `cause: "budget"`. */
export function enforcePackShellByteCap(
  result: PackResult,
  workspaceRoot: string,
  maxBytes: number = PACK_SHELL_SAFE_BYTES,
): PackResult {
  if (maxBytes <= 0 || Buffer.byteLength(formatPackText(result, workspaceRoot), "utf8") <= maxBytes) {
    return result;
  }

  const next: PackResult = {
    ...result,
    ...(result.shapes !== undefined ? { shapes: [...result.shapes] } : {}),
    ...(result.reach !== undefined ? { reach: [...result.reach] } : {}),
    ...(result.callers !== undefined
      ? {
          callers: {
            ...result.callers,
            entries: [...result.callers.entries],
            ...(result.callers.inactiveCfgCandidates !== undefined
              ? { inactiveCfgCandidates: [...result.callers.inactiveCfgCandidates] }
              : {}),
            ...(result.callers.usages !== undefined ? { usages: [...result.callers.usages] } : {}),
          },
        }
      : {}),
    budget: {
      ...result.budget,
      dropped: [...result.budget.dropped],
    },
  };

  const recordDrop = (item: PackDroppedItem): void => {
    const exists = next.budget.dropped.some(
      (d) => d.section === item.section && d.name === item.name && d.cause === item.cause,
    );
    if (!exists) {
      next.budget.dropped.push(item);
    }
    next.budget.truncated = true;
  };

  const recomputeUsedTokens = (): void => {
    let used = estimatePackTokens(Buffer.byteLength(next.body.body, "utf8"));
    if (next.imports !== undefined) {
      const importsBlock = `--- imports (${displayPath(next.file, workspaceRoot)}:${next.imports.startLine}-${next.imports.endLine}) ---\n${next.imports.text}`;
      used += estimatePackTokens(Buffer.byteLength(importsBlock, "utf8"));
    }
    if (next.shapes !== undefined) {
      for (const s of next.shapes) {
        used += estimatePackTokens(Buffer.byteLength(s.block, "utf8"));
      }
    }
    if (next.reach !== undefined) {
      for (const r of next.reach) {
        used += estimatePackTokens(reachEntryChars(r, workspaceRoot));
      }
    }
    if (next.callers !== undefined) {
      for (const c of next.callers.entries) {
        used += estimatePackTokens(callerEntryChars(c, workspaceRoot));
      }
      if (next.callers.inactiveCfgCandidates !== undefined && next.callers.inactiveCfgCandidates.length > 0) {
        used += estimatePackTokens(56);
        for (const ic of next.callers.inactiveCfgCandidates) {
          used += estimatePackTokens(estimateInactiveCandidateBytes(ic, workspaceRoot));
        }
      }
      if (next.callers.usages !== undefined) {
        for (const u of next.callers.usages) {
          used += estimatePackTokens(usageWindowChars(u, workspaceRoot));
        }
      }
    }
    next.budget.usedTokens = used;
  };

  const shownPath = displayPath(next.file, workspaceRoot);
  const trimBodyLinesOnce = (curBytes: number, minBodyBytes: number): boolean => {
    if (!next.body.body.includes("\n")) {
      return false;
    }
    const excess = curBytes - maxBytes;
    const curBodyTextBytes = Buffer.byteLength(formatBodyText(next.body, workspaceRoot), "utf8");
    const footerAllowance = 220 + Buffer.byteLength(shownPath, "utf8");
    const targetBodyBytes = Math.max(minBodyBytes, Math.min(curBodyTextBytes - excess - footerAllowance, curBodyTextBytes - 200));
    const cappedBody = applyBodyBudget(next.body, Math.max(1, Math.floor(targetBodyBytes / 4)), {
      headerPath: shownPath,
    });
    if (Buffer.byteLength(cappedBody.body, "utf8") < Buffer.byteLength(next.body.body, "utf8")) {
      next.body = cappedBody;
      next.budget.truncated = true;
      recomputeUsedTokens();
      return true;
    }
    return false;
  };

  let curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
  while (curBytes > maxBytes) {
    if (next.shapes !== undefined && next.shapes.length > 0) {
      const droppedShape = next.shapes.pop()!;
      recordDrop({ section: "shape", name: droppedShape.typeName, cause: "budget" });
      recomputeUsedTokens();
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (next.reach !== undefined && next.reach.length > 0) {
      const droppedReach = next.reach.pop()!;
      recordDrop({ section: "reach", name: droppedReach.name, cause: "budget" });
      recomputeUsedTokens();
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (next.callers?.usages !== undefined && next.callers.usages.length > 1) {
      next.callers.usages.pop();
      recordDrop({ section: "usages", cause: "budget" });
      recomputeUsedTokens();
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (next.imports !== undefined) {
      delete next.imports;
      recordDrop({ section: "imports", cause: "budget" });
      recomputeUsedTokens();
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (next.callers?.inactiveCfgCandidates !== undefined && next.callers.inactiveCfgCandidates.length > 0) {
      next.callers.inactiveCfgCandidates.pop();
      if (next.callers.inactiveCfgCandidates.length === 0) {
        delete next.callers.inactiveCfgCandidates;
      }
      next.callers.truncated = true;
      next.callers.provenZero = false;
      recordDrop({ section: "callers", name: "inactiveCfgCandidates", cause: "budget" });
      recomputeUsedTokens();
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (next.callers !== undefined && next.callers.entries.length > 1) {
      next.callers.entries.pop();
      next.callers.truncated = true;
      next.callers.provenZero = false;
      recordDrop({ section: "callers", cause: "budget" });
      recomputeUsedTokens();
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (trimBodyLinesOnce(curBytes, 128)) {
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (next.callers?.usages !== undefined && next.callers.usages.length > 0) {
      next.callers.usages.pop();
      recordDrop({ section: "usages", cause: "budget" });
      recomputeUsedTokens();
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (next.callers !== undefined && next.callers.entries.length > 0) {
      next.callers.entries.pop();
      next.callers.truncated = true;
      next.callers.provenZero = false;
      recordDrop({ section: "callers", cause: "budget" });
      recomputeUsedTokens();
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    if (trimBodyLinesOnce(curBytes, 4)) {
      curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
      continue;
    }
    const curLineBytes = Buffer.byteLength(next.body.body, "utf8");
    const excess = curBytes - maxBytes;
    const availLineBytes = curLineBytes - excess - 32;
    if (availLineBytes > 0 && availLineBytes < curLineBytes) {
      const sliced = sliceUtf8Safe(next.body.body, availLineBytes, " ...");
      if (Buffer.byteLength(sliced, "utf8") < curLineBytes) {
        next.body = { ...next.body, body: sliced, truncated: true, truncatedBy: "budget" };
        next.budget.truncated = true;
        recomputeUsedTokens();
        curBytes = Buffer.byteLength(formatPackText(next, workspaceRoot), "utf8");
        continue;
      }
    }
    break;
  }

  return next;
}
