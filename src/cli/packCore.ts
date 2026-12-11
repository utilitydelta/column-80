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
import { goTypesFromQualifiedUsage, spanTypesInPlay } from "../core/repairTypes";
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
import { computeSymbolBodySpan, type BodyResult } from "./bodyCore";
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
import { estimateInactiveCandidateBytes } from "./rustFeatures";
import {
  CS_CLI_STD_TYPE_NAMES,
  DEFAULT_SHAPE_BUDGET,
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
export const DEFAULT_PACK_MAX_TYPES = contextBoundsFor("frontier").rootCap;
export const DEFAULT_PACK_MAX_LINES = 0;
export const DEFAULT_PACK_MAX_CALLERS = 15;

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
    return baseCandidates.filter((name) => !CS_CLI_STD_TYPE_NAMES.has(name));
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
  return `  ${displayPath(entry.file, workspaceRoot)}:${entry.line}  ${entry.name}  | ${entry.signature}`.length;
}

function callerEntryChars(entry: CallerEntry, workspaceRoot: string): number {
  const base = `  ${displayPath(entry.file, workspaceRoot)}:${entry.line}  ${entry.name}`;
  return entry.snippet !== undefined ? `${base}  | ${entry.snippet}`.length : base.length;
}

function usageWindowChars(win: UsageWindowEntry, workspaceRoot: string): number {
  return `${displayPath(win.file, workspaceRoot)}:${win.startLine}-${win.endLine}\n${win.text}`.length;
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
  const resolved = await resolveCallableTarget(handle, file, params.target, "lsp", params.languageId);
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

  const body: BodyResult = {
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

  let usedTokens = estimatePackTokens(body.body.length);
  let budgetTruncated = false;
  const dropped: PackDroppedItem[] = [];

  // 2. Opt-in top-of-file `imports` (priority #2: immediately after `body`, dropped whole if over budget).
  let imports: ImportsSlice | undefined;
  if (params.withImports === true) {
    const extracted = extractFileImports(rawText, params.languageId);
    if (extracted !== undefined) {
      const importsBlock = `--- imports (${displayPath(file, workspaceRoot)}:${extracted.startLine}-${extracted.endLine}) ---\n${extracted.text}`;
      const importsTokens = estimatePackTokens(importsBlock.length);
      if (budget > 0 && usedTokens + importsTokens > budget) {
        dropped.push({ section: "imports", cause: "budget" });
        budgetTruncated = true;
      } else {
        imports = extracted;
        usedTokens += importsTokens;
      }
    }
  }

  // 3. Deterministic type mining & `shapes` (priority #3; skipped with 0 shape calls when --no-shapes).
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

      if (budget > 0 && usedTokens >= budget) {
        dropped.push({ section: "shape", name: candidateName, cause: "budget" });
        budgetTruncated = true;
        continue;
      }

      if (typeof handle.shape !== "function") {
        dropped.push({ section: "shape", name: candidateName, cause: "not-found" });
        continue;
      }

      // Always render shapes at frontier budget (`DEFAULT_SHAPE_BUDGET`), then
      // deduplicate and enforce whole-item pack admission below. Passing tight
      // `remaining` here would silently clip methods / Go const variants or
      // trigger `walkTokMaxFor`'s 2/3 strangle on shapes that fit whole.
      let outcome: ShapeOutcomeData;
      try {
        outcome = await handle.shape({
          typeName: candidateName,
          languageId: params.languageId,
          targetFile: file,
          budget: DEFAULT_SHAPE_BUDGET,
          projectRoot,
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
                budget: DEFAULT_SHAPE_BUDGET,
                projectRoot,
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

      const shapeTokens = estimatePackTokens(dedupedShape.block.length);
      if (budget > 0 && usedTokens + shapeTokens > budget) {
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
        ...(params.noTests === true && !params.noCallers ? { noTests: true } : {}),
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
          if (budget > 0 && usedTokens + cost > budget) {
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
        const keptCallers: CallerEntry[] = [];
        let callersDroppedByBudget = 0;
        for (const entry of callersData.callers) {
          const cost = estimatePackTokens(callerEntryChars(entry, workspaceRoot));
          if (budget > 0 && usedTokens + cost > budget) {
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
            if (budget > 0 && usedTokens + candCost > budget) {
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
        // Never spend leftover slack on lower-priority `usages` when Priority #4
        // `callers` already had to drop entries due to `--budget`.
        let keptUsages: UsageWindowEntry[] | undefined;
        if (params.usages) {
          keptUsages = [];
          const rawUsages = callersData.usages ?? [];
          if (callersDroppedByBudget > 0 || inactiveDroppedByBudget > 0) {
            if (rawUsages.length > 0) {
              budgetTruncated = true;
              dropped.push({ section: "usages", cause: "budget" });
            }
          } else {
            let usagesDroppedByBudget = 0;
            for (const win of rawUsages) {
              const cost = estimatePackTokens(usageWindowChars(win, workspaceRoot));
              if (budget > 0 && usedTokens + cost > budget) {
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

  return {
    status: "ok",
    result: {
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
    },
  };
}
