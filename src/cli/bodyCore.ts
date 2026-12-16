/**
 * Headless `c80 body` core: resolves any addressable symbol (callable or type /
 * constant / module) inside a file and slices ONLY its exact on-disk source
 * lines with optional doc comments, attributes/decorators, and `--max-lines`
 * truncation.
 *
 * Pure over an injected `DocumentSymbolCapable` seam so every language server
 * transport and unit-test fake shares identical slicing and truncation rules.
 */
import * as fs from "fs";
import * as path from "path";
import { criticizeLangFor } from "../core/criticizeLang";
import { sliceFunction } from "../core/criticizeSlice";
import type { DefinitionLocation, SourceCursor } from "../core/extraction";
import { attachRunStart, declarationHeadLine } from "../core/symbols";
import type { KindScheme } from "../core/tightenRatify";
import {
  extractRustImplDiskHeader,
  resolveAnySymbolTarget,
  splitQualifiedCallableSpec,
  type AmbiguousCandidate,
  type AmbiguousResolvedTarget,
  type CallableSpec,
  type DocumentSymbolCapable,
  type OutlineSymbolKind,
  type RelatedImplRef,
} from "./addressing";
import {
  extractFileHeaderSlice,
  extractFileImports,
  extractFileImportStatements,
  skipRustAttribute,
  skipRustBlockComment,
  type ImportsSlice,
} from "./importsSlice";
import { canonicalRoot } from "./paths";
import {
  extractRustMacroDeclaredPrimaryName,
  findRustFnInMacroRulesBody,
  findRustMacroInvocationAtLine,
  findRustMacroRulesDefinitions,
  isRustBraceWrapperMacroAtLine,
} from "./rustMacros";
import {
  MAX_REEXPORT_HOPS,
  parseRustPublicReexports,
  resolveRustPublicReexportHop,
  resolveRustSiblingModuleFiles,
  type RustPublicReexportEntry,
  type RustReexportOrigin,
} from "./rustReexports";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES, splitNormalizedLines } from "./verbatimWindows";

export {
  MAX_REEXPORT_HOPS,
  parseRustPublicReexports,
  resolveRustSiblingModuleFiles,
  type RustPublicReexportEntry,
  type RustReexportOrigin,
};

export type BodyTruncationCause = "max-lines" | "budget";

export interface BodyVariant {
  /** Verbatim leading #[cfg(...)] attribute(s), e.g. '#[cfg(feature = "recent-move")]'. */
  cfg: string;
  startLine: number;
  endLine: number;
  /** Exact 1-based declaration start line before `--context` padding (omitted when `context === 0`). */
  symbolStartLine?: number;
  /** Exact 1-based declaration end line before `--context` padding (omitted when `context === 0`). */
  symbolEndLine?: number;
  defLine: number;
  totalSymbolLines: number;
  truncated: boolean;
  /** Cause of truncation when `truncated === true` (`"max-lines"` or `"budget"`). */
  truncatedBy?: BodyTruncationCause;
  body: string;
}

export type BodyReexportOrigin = RustReexportOrigin;

export interface BodyMacroGeneratedOrigin {
  macroName: string;
  /** 1-based start line of the declaring macro invocation. */
  invocationStartLine: number;
  /** 1-based inclusive end line of the declaring macro invocation. */
  invocationEndLine: number;
}

export interface BodyResult {
  symbol: string;
  kind: OutlineSymbolKind | "header";
  file: string;
  languageId: string;
  /** 1-based inclusive start line of returned `body`. */
  startLine: number;
  /** 1-based inclusive end line of returned `body`. */
  endLine: number;
  /** Exact 1-based declaration start line before `--context` padding (omitted when `context === 0`). */
  symbolStartLine?: number;
  /** Exact 1-based declaration end line before `--context` padding (omitted when `context === 0`). */
  symbolEndLine?: number;
  /** 1-based declaration head line. */
  defLine: number;
  /** Full symbol span line count before `--max-lines`. */
  totalSymbolLines: number;
  truncated: boolean;
  /** Cause of truncation when `truncated === true` (`"max-lines"` or `"budget"`). */
  truncatedBy?: BodyTruncationCause;
  /** True ONLY when `--with-imports` was the sole section omitted or trimmed by `--budget`. */
  importsTruncated?: boolean;
  /** True on subsequent targets from the same canonical file in a batched
   *  `c80 body --with-imports` call whose file imports were already emitted above. */
  importsDeduped?: boolean;
  /** 1-based requested `:line` when line-centered slicing omitted lines above
   *  `startLine` to keep the requested line inside the truncated window. */
  anchoredLine?: number;
  /** Raw disk text (unnumbered) for lines `startLine..endLine`. */
  body: string;
  /** Top-of-file imports slice when `--with-imports` is requested and the file has imports. */
  imports?: ImportsSlice;
  /** Populated ONLY when a Rust symbol resolves to >= 2 `#[cfg(...)]`-guarded arms. */
  variants?: BodyVariant[];
  /** Original `#[cfg]` variant count when `--budget` trims `variants` below its full count. */
  totalVariants?: number;
  /** Populated ONLY when a Rust symbol was resolved through a barrel `pub use` re-export. */
  reexportedFrom?: BodyReexportOrigin;
  /** Populated ONLY when a Rust `Type::method` was resolved to a same-file
   *  `macro_rules!` definition generating that method. */
  macroGenerated?: BodyMacroGeneratedOrigin;
  /** Same-file Rust `impl` blocks targeting this `struct`/`enum`, when present. */
  relatedImpls?: RelatedImplRef[];
}

export interface BodyParams {
  file: string;
  languageId: string;
  target: CallableSpec;
  noDoc: boolean;
  /** Non-negative line cap (0 = unlimited). */
  maxLines: number;
  /** Context lines above and below symbol span (0..20, default 0). */
  context?: number;
  /** When true, attach top-of-file imports slice if the file has imports. */
  withImports?: boolean;
  /** Optional non-negative token budget (0 = unlimited, default 0). */
  budget?: number;
  /** Optional workspace root used to estimate workspace-relative header bytes under `--budget`. */
  workspaceRoot?: string;
  /** True when `--raw` formatting omits `NN | ` line-number prefixes. */
  raw?: boolean;
}

/** Optional `definition()` capability alongside `documentSymbols()` for Rust
 *  `pub use` re-export resolution. */
export interface BodyExtractor extends DocumentSymbolCapable {
  definition?(cursor: SourceCursor): Promise<DefinitionLocation | undefined>;
}

export type BodyOutcomeData =
  | { status: "ok"; result: BodyResult }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

export const DEFAULT_BODY_MAX_LINES = 0;
export const DEFAULT_BODY_BUDGET = 2200;
export const BODY_SHELL_SAFE_BYTES = 9500;

/** Advance downward from `triviaStart0` past leading doc/comment lines while
 *  preserving attached attributes (`#[...]`) and decorators (`@...`), stopping
 *  no later than `head0`. */
function skipLeadingDocComments(
  lines: readonly string[],
  triviaStart0: number,
  head0: number,
  languageId: string,
): number {
  const isPython = languageId === "python";
  const isRust = languageId === "rust";
  let line = triviaStart0;
  let blockDepth = 0;

  while (line < head0) {
    const raw = lines[line] ?? "";
    if (isPython) {
      const trimmed = raw.trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        line++;
        continue;
      }
      break;
    }

    let i = 0;
    let stoppedOnNonComment = false;
    while (i < raw.length) {
      if (blockDepth > 0) {
        if (isRust && raw[i] === "/" && raw[i + 1] === "*") {
          blockDepth += 1;
          i += 2;
          continue;
        }
        if (raw[i] === "*" && raw[i + 1] === "/") {
          blockDepth -= 1;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      const ch = raw[i];
      if (ch === " " || ch === "\t" || ch === "\r") {
        i += 1;
        continue;
      }
      if (ch === "/" && raw[i + 1] === "/") {
        break;
      }
      if (ch === "/" && raw[i + 1] === "*") {
        blockDepth = 1;
        i += 2;
        continue;
      }
      stoppedOnNonComment = true;
      break;
    }

    if (stoppedOnNonComment) {
      break;
    }
    line++;
  }
  return Math.min(line, head0);
}

const MAX_LEADING_TRIVIA_FALLBACK_SCAN_LINES = 200;

function leadingIndentWidth(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") {
      width += 1;
    } else if (ch === "\t") {
      width += 4;
    } else {
      break;
    }
  }
  return width;
}

function isTsLikeBodyLanguage(languageId: string): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

export type LeadingTriviaComment =
  | { kind: "line"; text: string }
  | { kind: "block"; isJsDoc: boolean; lines: string[]; closedOnHeadLine: boolean };

const TS_REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "else",
  "do",
  "new",
]);

/** If `line[start]` opens a single-line JS/TS regex literal (`/pattern/flags`),
 *  return the index immediately after its closing `/` and flags; otherwise `-1`.
 *  Callers must check `//` and `/*` comments before invoking this helper. */
function trySkipTsRegexLiteral(line: string, start: number): number {
  if (line[start] !== "/" || line[start + 1] === "/" || line[start + 1] === "*") {
    return -1;
  }
  let inClass = false;
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\") {
      if (i + 1 >= line.length) {
        return -1;
      }
      i += 2;
      continue;
    }
    if (inClass) {
      if (ch === "]") {
        inClass = false;
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      i += 1;
      continue;
    }
    if (ch === "/") {
      i += 1;
      while (i < line.length && /[A-Za-z]/.test(line[i])) {
        i += 1;
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

/** Advance one non-delimiter token inside a JS/TS decorator expression and
 *  update `canStartRegex` so regex literals are distinguished from `/`. */
function advanceTsRegexContextToken(
  line: string,
  i: number,
  state: { canStartRegex: boolean; afterDot: boolean },
): number {
  const ch = line[i];
  if (ch === " " || ch === "\t" || ch === "\r") {
    return i + 1;
  }
  if (ch === ".") {
    state.canStartRegex = false;
    state.afterDot = true;
    return i + 1;
  }
  if (/[A-Za-z_$]/.test(ch)) {
    let end = i + 1;
    while (end < line.length && /[A-Za-z0-9_$]/.test(line[end])) {
      end += 1;
    }
    const word = line.slice(i, end);
    state.canStartRegex = !state.afterDot && TS_REGEX_PREFIX_KEYWORDS.has(word);
    state.afterDot = false;
    return end;
  }
  if (/[0-9]/.test(ch)) {
    state.canStartRegex = false;
    state.afterDot = false;
    return i + 1;
  }
  if ((ch === "+" && line[i + 1] === "+") || (ch === "-" && line[i + 1] === "-")) {
    state.afterDot = false;
    return i + 2;
  }
  if (ch === "!") {
    // Preserve unary `!` (canStartRegex=true -> !/re/) vs postfix TS non-null `x!` (false -> x! / y).
    state.afterDot = false;
    return i + 1;
  }
  state.canStartRegex = true;
  state.afterDot = false;
  return i + 1;
}

/** Audit whether `[start0, head0 - 1]` consists strictly of contiguous leading
 *  trivia (comments, doc comments, attributes/decorators, or multi-line
 *  attribute/block-comment continuations) with ZERO sibling declaration/code
 *  tokens on any line. Returns `head0` if valid, or the 0-based index of the
 *  offending non-trivia line. When `comments` is supplied, records every
 *  top-level line/block comment encountered outside attributes and strings. */
function scanLeadingTrivia(
  lines: readonly string[],
  start0: number,
  head0: number,
  languageId: string,
  allowAttributeCloseOnHead = false,
  comments?: LeadingTriviaComment[],
): number {
  const isRust = languageId === "rust";
  const isCSharp = languageId === "csharp";
  const isPython = languageId === "python";
  const isTsLike = isTsLikeBodyLanguage(languageId);
  const isDecoratorLang = isPython || isTsLike;

  let blockCommentDepth = 0;
  let attrKind: "bracket" | "decorator" | null = null;
  let attrDepth = 0;
  let literal: string | undefined;
  const templateExprBraceDepths: number[] = [];
  const tsRegexState = { canStartRegex: true, afterDot: false };
  let rawHashes = -1;
  let csVerbatimString = false;
  let csRawQuotes = 0;
  let topBlockLines: string[] | undefined;
  let topBlockIsJsDoc = false;
  let topBlockLineStart = 0;

  for (let idx = start0; idx < head0; idx++) {
    const line = lines[idx] ?? "";
    if (blockCommentDepth === 0 && attrKind === null && line.trim() === "") {
      return idx;
    }
    if (topBlockLines !== undefined) {
      topBlockLineStart = 0;
    }

    let afterDecoratorChain = false;
    let literalContinued = false;
    let i = 0;
    while (i < line.length) {
      const ch = line[i];

      if (blockCommentDepth > 0) {
        if (isRust && ch === "/" && line[i + 1] === "*") {
          blockCommentDepth += 1;
          i += 2;
          continue;
        }
        if (ch === "*" && line[i + 1] === "/") {
          blockCommentDepth -= 1;
          if (blockCommentDepth === 0 && topBlockLines !== undefined) {
            topBlockLines.push(line.slice(topBlockLineStart, i));
            comments?.push({
              kind: "block",
              isJsDoc: topBlockIsJsDoc,
              lines: topBlockLines,
              closedOnHeadLine: false,
            });
            topBlockLines = undefined;
          }
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      if (attrKind !== null) {
        if (rawHashes >= 0) {
          if (ch === '"') {
            let matched = true;
            for (let h = 1; h <= rawHashes; h++) {
              if (line[i + h] !== "#") {
                matched = false;
                break;
              }
            }
            if (matched) {
              i += rawHashes + 1;
              rawHashes = -1;
              continue;
            }
          }
          i += 1;
          continue;
        }
        if (csRawQuotes > 0) {
          if (ch === '"') {
            let q = 0;
            while (i + q < line.length && line[i + q] === '"') {
              q += 1;
            }
            if (q >= csRawQuotes) {
              i += csRawQuotes;
              csRawQuotes = 0;
              continue;
            }
            i += q;
            continue;
          }
          i += 1;
          continue;
        }
        if (csVerbatimString) {
          if (ch === '"') {
            if (line[i + 1] === '"') {
              i += 2;
              continue;
            }
            csVerbatimString = false;
          }
          i += 1;
          continue;
        }
        if (literal !== undefined) {
          if (literal.length === 3) {
            if (ch === "\\") {
              i += 2;
              continue;
            }
            if (line.slice(i, i + 3) === literal) {
              literal = undefined;
              i += 3;
              continue;
            }
            i += 1;
            continue;
          }
          if (ch === "\\") {
            if (!isCSharp && (i === line.length - 1 || (i === line.length - 2 && line[i + 1] === "\r"))) {
              literalContinued = true;
            }
            i += 2;
            continue;
          }
          if (literal === "`" && isTsLike && ch === "$" && line[i + 1] === "{") {
            literal = undefined;
            templateExprBraceDepths.push(0);
            tsRegexState.canStartRegex = true;
            tsRegexState.afterDot = false;
            i += 2;
            continue;
          }
          if (ch === literal) {
            literal = undefined;
            tsRegexState.canStartRegex = false;
            tsRegexState.afterDot = false;
          }
          i += 1;
          continue;
        }
        if (!isPython && ch === "/" && line[i + 1] === "/") {
          break;
        }
        if (isPython && ch === "#") {
          break;
        }
        if (!isPython && ch === "/" && line[i + 1] === "*") {
          blockCommentDepth = 1;
          i += 2;
          continue;
        }
        if (isTsLike && attrKind === "decorator" && ch === "/" && tsRegexState.canStartRegex) {
          const regexEnd = trySkipTsRegexLiteral(line, i);
          if (regexEnd > i) {
            tsRegexState.canStartRegex = false;
            tsRegexState.afterDot = false;
            i = regexEnd;
            continue;
          }
        }
        if (isRust && (ch === "r" || ch === "b" || ch === "c")) {
          const prev = i > 0 ? line[i - 1] : "";
          if (!/[A-Za-z0-9_]/.test(prev)) {
            let rIdx = i;
            if ((ch === "b" || ch === "c") && line[i + 1] === "r") {
              rIdx = i + 1;
            }
            if (line[rIdx] === "r") {
              let k = rIdx + 1;
              while (k < line.length && line[k] === "#") {
                k += 1;
              }
              if (line[k] === '"') {
                rawHashes = k - (rIdx + 1);
                i = k + 1;
                continue;
              }
            }
          }
        }
        if (isCSharp) {
          if (ch === "@" && line[i + 1] === '"') {
            csVerbatimString = true;
            i += 2;
            continue;
          }
          if (
            ((ch === "$" && line[i + 1] === "@") || (ch === "@" && line[i + 1] === "$")) &&
            line[i + 2] === '"'
          ) {
            csVerbatimString = true;
            i += 3;
            continue;
          }
          if (ch === '"' && line[i + 1] === '"' && line[i + 2] === '"') {
            let q = 3;
            while (i + q < line.length && line[i + q] === '"') {
              q += 1;
            }
            csRawQuotes = q;
            i += q;
            continue;
          }
        }
        if (isPython && (line.slice(i, i + 3) === '"""' || line.slice(i, i + 3) === "'''")) {
          literal = line.slice(i, i + 3);
          i += 3;
          continue;
        }
        if (ch === '"') {
          literal = '"';
          i += 1;
          continue;
        }
        if (ch === "`" && isTsLike) {
          literal = "`";
          i += 1;
          continue;
        }
        if (ch === "'") {
          if (isRust) {
            const m = RUST_CHAR_LITERAL_RE.exec(line.slice(i, i + 16));
            if (m !== null) {
              i += m[0].length;
              continue;
            }
          } else {
            literal = "'";
            i += 1;
            continue;
          }
        }
        if (isTsLike && templateExprBraceDepths.length > 0) {
          if (ch === "{") {
            templateExprBraceDepths[templateExprBraceDepths.length - 1] += 1;
            tsRegexState.canStartRegex = true;
            tsRegexState.afterDot = false;
            i += 1;
            continue;
          }
          if (ch === "}") {
            const topIdx = templateExprBraceDepths.length - 1;
            if (templateExprBraceDepths[topIdx] > 0) {
              templateExprBraceDepths[topIdx] -= 1;
              tsRegexState.canStartRegex = true;
              tsRegexState.afterDot = false;
            } else {
              templateExprBraceDepths.pop();
              literal = "`";
            }
            i += 1;
            continue;
          }
        }
        if (attrKind === "bracket") {
          if (ch === "[") {
            attrDepth += 1;
          } else if (ch === "]") {
            attrDepth -= 1;
            if (attrDepth <= 0) {
              attrKind = null;
              attrDepth = 0;
            }
          }
        } else {
          if (ch === "(" || ch === "[" || ch === "{") {
            attrDepth += 1;
            tsRegexState.canStartRegex = true;
            tsRegexState.afterDot = false;
          } else if (ch === ")" || ch === "]" || ch === "}") {
            attrDepth -= 1;
            tsRegexState.canStartRegex = ch === "}";
            tsRegexState.afterDot = false;
            if (attrDepth <= 0 && templateExprBraceDepths.length === 0) {
              attrKind = null;
              attrDepth = 0;
              afterDecoratorChain = true;
            }
          } else if (isTsLike) {
            i = advanceTsRegexContextToken(line, i, tsRegexState);
            continue;
          }
        }
        i += 1;
        continue;
      }

      if (ch === " " || ch === "\t") {
        i += 1;
        continue;
      }
      if (!isPython && ch === "/" && line[i + 1] === "/") {
        comments?.push({ kind: "line", text: line.slice(i) });
        break;
      }
      if (isPython && ch === "#") {
        comments?.push({ kind: "line", text: line.slice(i) });
        break;
      }
      if (!isPython && ch === "/" && line[i + 1] === "*") {
        blockCommentDepth = 1;
        if (comments !== undefined) {
          topBlockIsJsDoc = line[i + 2] === "*" && line[i + 3] !== "*" && line[i + 3] !== "/";
          topBlockLines = [];
          topBlockLineStart = Math.min(line.length, i + (topBlockIsJsDoc ? 3 : 2));
        }
        i += 2;
        continue;
      }
      if (isRust && ch === "#") {
        let p = i + 1;
        while (p < line.length && (line[p] === " " || line[p] === "\t")) {
          p += 1;
        }
        if (line[p] === "!") {
          p += 1;
          while (p < line.length && (line[p] === " " || line[p] === "\t")) {
            p += 1;
          }
        }
        if (line[p] === "[") {
          attrKind = "bracket";
          attrDepth = 1;
          i = p + 1;
          continue;
        }
        return idx;
      }
      if (isCSharp && ch === "[") {
        attrKind = "bracket";
        attrDepth = 1;
        i += 1;
        continue;
      }
      if (isDecoratorLang && afterDecoratorChain) {
        if (ch === ".") {
          let j = i + 1;
          while (j < line.length && (line[j] === " " || line[j] === "\t")) {
            j += 1;
          }
          if (!/[A-Za-z_$]/.test(line[j] ?? "")) {
            return idx;
          }
          j += 1;
          while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) {
            j += 1;
          }
          i = j;
          continue;
        }
        if (ch === "(" || ch === "[") {
          attrKind = "decorator";
          attrDepth = 1;
          tsRegexState.canStartRegex = true;
          tsRegexState.afterDot = false;
          afterDecoratorChain = false;
          i += 1;
          continue;
        }
        if (isTsLike && ch === "<") {
          let angle = 1;
          let k = i + 1;
          let innerQuote: string | undefined;
          const innerTplBraces: number[] = [];
          while (k < line.length && angle > 0) {
            const c = line[k];
            if (innerQuote !== undefined) {
              if (c === "\\") {
                k += 2;
                continue;
              }
              if (innerQuote === "`" && c === "$" && line[k + 1] === "{") {
                innerQuote = undefined;
                innerTplBraces.push(0);
                k += 2;
                continue;
              }
              if (c === innerQuote) {
                innerQuote = undefined;
              }
              k += 1;
              continue;
            }
            if (innerTplBraces.length > 0) {
              if (c === "{") {
                innerTplBraces[innerTplBraces.length - 1] += 1;
                k += 1;
                continue;
              }
              if (c === "}") {
                const top = innerTplBraces.length - 1;
                if (innerTplBraces[top] > 0) {
                  innerTplBraces[top] -= 1;
                } else {
                  innerTplBraces.pop();
                  innerQuote = "`";
                }
                k += 1;
                continue;
              }
            }
            if (c === '"' || c === "'" || c === "`") {
              innerQuote = c;
              k += 1;
              continue;
            }
            if (c === "=" && line[k + 1] === ">") {
              k += 2;
              continue;
            }
            if (c === "<") angle += 1;
            else if (c === ">") angle -= 1;
            k += 1;
          }
          if (angle === 0 && innerQuote === undefined && innerTplBraces.length === 0) {
            i = k;
            continue;
          }
          return idx;
        }
      }
      if (isDecoratorLang && ch === "@") {
        if (/[A-Za-z_$]/.test(line[i + 1] ?? "")) {
          let j = i + 2;
          while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) {
            j += 1;
          }
          i = j;
          afterDecoratorChain = true;
          continue;
        }
        if (isPython && line[i + 1] === "(") {
          attrKind = "decorator";
          attrDepth = 1;
          afterDecoratorChain = false;
          i += 2;
          continue;
        }
        return idx;
      }
      // Any other token is real code (e.g. a sibling one-line declaration).
      return idx;
    }

    if (blockCommentDepth > 0 && topBlockLines !== undefined) {
      topBlockLines.push(line.slice(topBlockLineStart));
    }

    // Regular Rust strings, JS/TS template backticks, Python triple-quoted
    // strings, and backslash line-continued strings (!isCSharp) legally span
    // newlines; reset only uncontinued single-line string literals.
    if (
      literal !== undefined &&
      !literalContinued &&
      literal !== "`" &&
      literal.length !== 3 &&
      !(isRust && literal === '"')
    ) {
      literal = undefined;
    }
  }

  if (
    blockCommentDepth === 0 &&
    attrKind === null &&
    rawHashes < 0 &&
    !csVerbatimString &&
    csRawQuotes === 0 &&
    literal === undefined &&
    templateExprBraceDepths.length === 0
  ) {
    return head0;
  }

  if (allowAttributeCloseOnHead && (attrKind !== null || blockCommentDepth > 0) && head0 < lines.length) {
    const headLine = lines[head0] ?? "";
    let i = 0;
    while (i < headLine.length) {
      const ch = headLine[i];
      if (blockCommentDepth > 0) {
        if (isRust && ch === "/" && headLine[i + 1] === "*") {
          blockCommentDepth += 1;
          i += 2;
          continue;
        }
        if (ch === "*" && headLine[i + 1] === "/") {
          blockCommentDepth -= 1;
          if (
            blockCommentDepth === 0 &&
            attrKind === null &&
            rawHashes < 0 &&
            !csVerbatimString &&
            csRawQuotes === 0 &&
            literal === undefined &&
            templateExprBraceDepths.length === 0
          ) {
            if (topBlockLines !== undefined) {
              topBlockLines.push(headLine.slice(0, i));
              comments?.push({
                kind: "block",
                isJsDoc: topBlockIsJsDoc,
                lines: topBlockLines,
                closedOnHeadLine: true,
              });
              topBlockLines = undefined;
            }
            return head0;
          }
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (rawHashes >= 0) {
        if (ch === '"') {
          let matched = true;
          for (let h = 1; h <= rawHashes; h++) {
            if (headLine[i + h] !== "#") {
              matched = false;
              break;
            }
          }
          if (matched) {
            i += rawHashes + 1;
            rawHashes = -1;
            continue;
          }
        }
        i += 1;
        continue;
      }
      if (csRawQuotes > 0) {
        if (ch === '"') {
          let q = 0;
          while (i + q < headLine.length && headLine[i + q] === '"') {
            q += 1;
          }
          if (q >= csRawQuotes) {
            i += csRawQuotes;
            csRawQuotes = 0;
            continue;
          }
          i += q;
          continue;
        }
        i += 1;
        continue;
      }
      if (csVerbatimString) {
        if (ch === '"') {
          if (headLine[i + 1] === '"') {
            i += 2;
            continue;
          }
          csVerbatimString = false;
        }
        i += 1;
        continue;
      }
      if (literal !== undefined) {
        if (literal.length === 3) {
          if (ch === "\\") {
            i += 2;
            continue;
          }
          if (headLine.slice(i, i + 3) === literal) {
            literal = undefined;
            i += 3;
            continue;
          }
          i += 1;
          continue;
        }
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (literal === "`" && isTsLike && ch === "$" && headLine[i + 1] === "{") {
          literal = undefined;
          templateExprBraceDepths.push(0);
          tsRegexState.canStartRegex = true;
          tsRegexState.afterDot = false;
          i += 2;
          continue;
        }
        if (ch === literal) {
          literal = undefined;
          tsRegexState.canStartRegex = false;
          tsRegexState.afterDot = false;
        }
        i += 1;
        continue;
      }
      if (!isPython && ch === "/" && headLine[i + 1] === "/") {
        break;
      }
      if (isPython && ch === "#") {
        break;
      }
      if (!isPython && ch === "/" && headLine[i + 1] === "*") {
        blockCommentDepth = 1;
        i += 2;
        continue;
      }
      if (isTsLike && attrKind === "decorator" && ch === "/" && tsRegexState.canStartRegex) {
        const regexEnd = trySkipTsRegexLiteral(headLine, i);
        if (regexEnd > i) {
          tsRegexState.canStartRegex = false;
          tsRegexState.afterDot = false;
          i = regexEnd;
          continue;
        }
      }
      if (isRust && (ch === "r" || ch === "b" || ch === "c")) {
        const prev = i > 0 ? headLine[i - 1] : "";
        if (!/[A-Za-z0-9_]/.test(prev)) {
          let rIdx = i;
          if ((ch === "b" || ch === "c") && headLine[i + 1] === "r") {
            rIdx = i + 1;
          }
          if (headLine[rIdx] === "r") {
            let k = rIdx + 1;
            while (k < headLine.length && headLine[k] === "#") {
              k += 1;
            }
            if (headLine[k] === '"') {
              rawHashes = k - (rIdx + 1);
              i = k + 1;
              continue;
            }
          }
        }
      }
      if (isCSharp) {
        if (ch === "@" && headLine[i + 1] === '"') {
          csVerbatimString = true;
          i += 2;
          continue;
        }
        if (
          ((ch === "$" && headLine[i + 1] === "@") || (ch === "@" && headLine[i + 1] === "$")) &&
          headLine[i + 2] === '"'
        ) {
          csVerbatimString = true;
          i += 3;
          continue;
        }
        if (ch === '"' && headLine[i + 1] === '"' && headLine[i + 2] === '"') {
          let q = 3;
          while (i + q < headLine.length && headLine[i + q] === '"') {
            q += 1;
          }
          csRawQuotes = q;
          i += q;
          continue;
        }
      }
      if (isPython && (headLine.slice(i, i + 3) === '"""' || headLine.slice(i, i + 3) === "'''")) {
        literal = headLine.slice(i, i + 3);
        i += 3;
        continue;
      }
      if (ch === '"') {
        literal = '"';
        i += 1;
        continue;
      }
      if (ch === "`" && isTsLike) {
        literal = "`";
        i += 1;
        continue;
      }
      if (ch === "'") {
        if (isRust) {
          const m = RUST_CHAR_LITERAL_RE.exec(headLine.slice(i, i + 16));
          if (m !== null) {
            i += m[0].length;
            continue;
          }
        } else {
          literal = "'";
          i += 1;
          continue;
        }
      }
      if (isTsLike && templateExprBraceDepths.length > 0) {
        if (ch === "{") {
          templateExprBraceDepths[templateExprBraceDepths.length - 1] += 1;
          tsRegexState.canStartRegex = true;
          tsRegexState.afterDot = false;
          i += 1;
          continue;
        }
        if (ch === "}") {
          const topIdx = templateExprBraceDepths.length - 1;
          if (templateExprBraceDepths[topIdx] > 0) {
            templateExprBraceDepths[topIdx] -= 1;
            tsRegexState.canStartRegex = true;
            tsRegexState.afterDot = false;
          } else {
            templateExprBraceDepths.pop();
            literal = "`";
          }
          i += 1;
          continue;
        }
      }
      if (attrKind === "bracket") {
        if (ch === "[") {
          attrDepth += 1;
        } else if (ch === "]") {
          attrDepth -= 1;
          if (attrDepth <= 0) {
            return head0;
          }
        }
      } else {
        if (ch === "(" || ch === "[" || ch === "{") {
          attrDepth += 1;
          tsRegexState.canStartRegex = true;
          tsRegexState.afterDot = false;
        } else if (ch === ")" || ch === "]" || ch === "}") {
          attrDepth -= 1;
          tsRegexState.canStartRegex = ch === "}";
          tsRegexState.afterDot = false;
          if (attrDepth <= 0 && templateExprBraceDepths.length === 0) {
            return head0;
          }
        } else if (isTsLike) {
          i = advanceTsRegexContextToken(headLine, i, tsRegexState);
          continue;
        }
      }
      i += 1;
    }
  }

  return start0;
}

function auditPureLeadingTrivia(
  lines: readonly string[],
  start0: number,
  head0: number,
  languageId: string,
  allowAttributeCloseOnHead = false,
): number {
  return scanLeadingTrivia(lines, start0, head0, languageId, allowAttributeCloseOnHead);
}

/** Collect top-level line and block comments from validated leading trivia in
 *  `[start0, head0)` without ever reading inside multi-line attribute/decorator
 *  strings or nested non-doc block comments. */
export function collectLeadingTriviaComments(
  lines: readonly string[],
  start0: number,
  head0: number,
  languageId: string,
  allowAttributeCloseOnHead = languageId !== "python",
): LeadingTriviaComment[] {
  const comments: LeadingTriviaComment[] = [];
  const end = scanLeadingTrivia(lines, start0, head0, languageId, allowAttributeCloseOnHead, comments);
  return end === head0 ? comments : [];
}

/** Return the earliest 0-based line in `[candidateStart0, head0]` whose entire
 *  suffix up to `head0 - 1` is pure leading trivia (never sibling code). */
export function findStrictLeadingTriviaStart(
  lines: readonly string[],
  candidateStart0: number,
  head0: number,
  languageId: string,
  allowAttributeCloseOnHead = false,
): number {
  let start = Math.max(0, Math.min(candidateStart0, head0));
  while (start < head0) {
    const badLine = auditPureLeadingTrivia(lines, start, head0, languageId, allowAttributeCloseOnHead);
    if (badLine === head0) {
      return start;
    }
    start = badLine + 1;
  }
  return head0;
}

/** Return the earliest 0-based line of attached leading trivia (docs, comments,
 *  attributes/decorators) for the declaration heading at `head0`. Runs
 *  `attachRunStart` first, then falls back to a bounded upward
 *  `findStrictLeadingTriviaStart` scan for non-Python languages when a
 *  multi-line attribute/decorator closes at column 0 on `head0` or spans an
 *  internal blank line. */
export function findAttachedLeadingTriviaStart(
  lines: readonly string[],
  head0: number,
  languageId: string,
  allowAttrCloseOnHead = languageId !== "python",
): number {
  if (head0 <= 0 || head0 >= lines.length) {
    return Math.max(0, Math.min(head0, lines.length));
  }
  const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
  const lineComments = languageId === "python" ? ["#"] : [];
  const start0 = findStrictLeadingTriviaStart(
    lines,
    attachRunStart(getLine, head0, lineComments),
    head0,
    languageId,
    allowAttrCloseOnHead,
  );
  if (
    allowAttrCloseOnHead &&
    languageId !== "python" &&
    (start0 === head0 ||
      (start0 > 0 &&
        ((lines[start0 - 1] ?? "").trim() === "" ||
          leadingIndentWidth(lines[start0 - 1] ?? "") > leadingIndentWidth(lines[head0] ?? "") ||
          /(?:[\])]|\*\/)/.test(lines[start0 - 1] ?? ""))))
  ) {
    const fallbackStart0 = findStrictLeadingTriviaStart(
      lines,
      Math.max(0, head0 - MAX_LEADING_TRIVIA_FALLBACK_SCAN_LINES),
      head0,
      languageId,
      true,
    );
    if (fallbackStart0 < start0) {
      return fallbackStart0;
    }
  }
  return start0;
}

export interface SymbolBodySlice {
  startLine: number;
  endLine: number;
  symbolStartLine?: number;
  symbolEndLine?: number;
  defLine: number;
  totalSymbolLines: number;
  truncated: boolean;
  anchoredLine?: number;
  body: string;
}

/** Pure line-span slicer for a resolved symbol. Reuses `sliceFunction` for
 *  callables when applicable and `attachRunStart` (`src/core/symbols.ts`) for
 *  multi-line attributes, decorators, block comments, and non-callable decls,
 *  guaranteeing the closing line of the LSP range is never lost and preceding
 *  sibling declarations are never over-captured. */
export function computeSymbolBodySpan(
  lines: readonly string[],
  opts: {
    symbol: string;
    defLine: number;
    rangeStartLine: number;
    rangeEndLine: number;
    isCallable: boolean;
    languageId: string;
    noDoc: boolean;
    maxLines: number;
    context?: number;
    anchorLine?: number;
    minStartLine?: number;
  },
): SymbolBodySlice {
  const totalFileLines = lines.length;
  const maxIdx = Math.max(0, totalFileLines - 1);
  const defLine0 = Math.min(maxIdx, Math.max(0, opts.defLine - 1));
  const rangeStart0 = Math.min(maxIdx, Math.max(0, opts.rangeStartLine - 1));
  const rangeEnd0 = Math.min(maxIdx, Math.max(defLine0, opts.rangeEndLine - 1));

  const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
  const lineComments = opts.languageId === "python" ? ["#"] : [];
  const head0 = declarationHeadLine(getLine, Math.min(rangeStart0, defLine0), defLine0, lineComments);
  const allowAttrCloseOnHead = opts.languageId !== "python";
  let withDocStart0 = findAttachedLeadingTriviaStart(lines, head0, opts.languageId, allowAttrCloseOnHead);
  let fullEnd0 = rangeEnd0;

  if (opts.isCallable) {
    const lang = criticizeLangFor(opts.languageId);
    if (lang !== undefined) {
      const fn = sliceFunction(
        lines,
        Math.min(rangeStart0, head0) + 1,
        rangeEnd0 + 1,
        opts.symbol,
        lang,
      );
      if (fn !== undefined) {
        const slicedStart0 = Math.max(0, fn.startLine - 1);
        const slicedEnd0 = Math.min(maxIdx, slicedStart0 + fn.lines.length - 1);
        const strictSlicedStart0 = findStrictLeadingTriviaStart(
          lines,
          slicedStart0,
          head0,
          opts.languageId,
          allowAttrCloseOnHead,
        );
        if (opts.languageId !== "python" && strictSlicedStart0 < withDocStart0) {
          withDocStart0 = strictSlicedStart0;
        }
        if (slicedEnd0 > fullEnd0) {
          fullEnd0 = slicedEnd0;
        }
      }
    }
  }

  if (opts.minStartLine !== undefined && Number.isInteger(opts.minStartLine)) {
    withDocStart0 = Math.max(withDocStart0, Math.min(head0, Math.max(0, opts.minStartLine - 1)));
  }

  const fullStart0 = opts.noDoc
    ? skipLeadingDocComments(lines, withDocStart0, head0, opts.languageId)
    : withDocStart0;

  const baseStartLine = fullStart0 + 1;
  const fullEndLine = fullEnd0 + 1;
  const totalSymbolLines = fullEndLine - baseStartLine + 1;
  const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 0;
  const truncated = maxLines > 0 && totalSymbolLines > maxLines;
  const baseEndLine = truncated ? baseStartLine + maxLines - 1 : fullEndLine;
  const context =
    opts.context !== undefined && Number.isInteger(opts.context) && opts.context > 0 ? opts.context : 0;
  const anchorLine =
    opts.anchorLine !== undefined && Number.isInteger(opts.anchorLine) ? opts.anchorLine : undefined;

  // Line-centered `--max-lines` slicing for `<file>:<line>` when top-down
  // truncation would drop `anchorLine`.
  if (
    truncated &&
    anchorLine !== undefined &&
    anchorLine >= baseStartLine &&
    anchorLine <= fullEndLine &&
    anchorLine > baseEndLine
  ) {
    const winLen = maxLines;
    let before: number;
    if (context > 0) {
      before =
        2 * context + 1 <= winLen
          ? Math.max(context, Math.min(winLen - 1 - context, Math.floor((winLen - 1) * 0.4)))
          : Math.floor((winLen - 1) / 2);
    } else {
      before = Math.floor((winLen - 1) * 0.4);
    }
    let sliceStart = anchorLine - before;
    let sliceEnd = sliceStart + winLen - 1;
    if (sliceEnd > fullEndLine) {
      sliceEnd = fullEndLine;
      sliceStart = Math.max(baseStartLine, sliceEnd - winLen + 1);
    }
    if (sliceStart < baseStartLine) {
      sliceStart = baseStartLine;
      sliceEnd = Math.min(fullEndLine, sliceStart + winLen - 1);
    }
    const body = lines.slice(sliceStart - 1, sliceEnd).join("\n");
    const anchored = sliceStart > baseStartLine ? anchorLine : undefined;
    return {
      startLine: sliceStart,
      endLine: sliceEnd,
      ...(context > 0 ? { symbolStartLine: sliceStart, symbolEndLine: sliceEnd } : {}),
      defLine: defLine0 + 1,
      totalSymbolLines,
      truncated: true,
      ...(anchored !== undefined ? { anchoredLine: anchored } : {}),
      body,
    };
  }

  if (context > 0 && totalFileLines > 0) {
    const startLine = Math.max(1, baseStartLine - context);
    // Preserve leading context above the declaration, but never pad past a
    // `--max-lines` truncation cut-off into the truncated tail of the symbol.
    const endLine = truncated ? baseEndLine : Math.min(totalFileLines, baseEndLine + context);
    const body = lines.slice(startLine - 1, endLine).join("\n");
    return {
      startLine,
      endLine,
      symbolStartLine: baseStartLine,
      symbolEndLine: baseEndLine,
      defLine: defLine0 + 1,
      totalSymbolLines,
      truncated,
      body,
    };
  }

  const body = lines.slice(baseStartLine - 1, baseEndLine).join("\n");
  return {
    startLine: baseStartLine,
    endLine: baseEndLine,
    defLine: defLine0 + 1,
    totalSymbolLines,
    truncated,
    body,
  };
}

const RUST_CHAR_LITERAL_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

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
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
    }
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
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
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
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      depth -= 1;
    }
    i += 1;
  }
  return i;
}

function stripRustComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      out += " ";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      out += " ";
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        out += text.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Strip Rust comments (replaced with `" "`), string/raw-string/byte-string/
 *  c-string literals (replaced with `""`), and char/byte-char literals
 *  (replaced with `''`), preserving positional token slots and `#[doc = ""]`
 *  attribute structure while keeping lifetimes (`'a`, `'static`) intact. */
function stripRustCommentsAndStrings(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      out += " ";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      out += " ";
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        out += '""';
        i = end;
        continue;
      }
    }
    if ((ch === "b" || ch === "c") && text[i + 1] === '"' && !(i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]))) {
      i = skipRustString(text, i + 1);
      out += '""';
      continue;
    }
    if (ch === "b" && text[i + 1] === "'" && !(i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]))) {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i + 1, i + 17));
      if (m !== null) {
        out += "''";
        i += 1 + m[0].length;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(text, i);
      out += '""';
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        out += "''";
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** True ONLY for Rust outer `#[cfg(...)]` attributes (strictly excluding
 *  `#[cfg_attr(...)]`, inner `#![cfg(...)]`, and non-cfg attributes). */
function isRustCfgAttribute(rawAttr: string): boolean {
  let i = 0;
  if (rawAttr[i] !== "#") {
    return false;
  }
  i += 1;
  while (i < rawAttr.length && /\s/.test(rawAttr[i])) {
    i += 1;
  }
  if (rawAttr[i] !== "[") {
    return false;
  }
  i += 1;
  while (i < rawAttr.length) {
    if (/\s/.test(rawAttr[i])) {
      i += 1;
      continue;
    }
    if (rawAttr[i] === "/" && rawAttr[i + 1] === "/") {
      const nl = rawAttr.indexOf("\n", i + 2);
      i = nl < 0 ? rawAttr.length : nl + 1;
      continue;
    }
    if (rawAttr[i] === "/" && rawAttr[i + 1] === "*") {
      i = skipRustBlockComment(rawAttr, i);
      continue;
    }
    break;
  }
  return /^cfg\s*\(/.test(rawAttr.slice(i));
}

function normalizeRustCfgAttr(rawAttr: string): string {
  if (!rawAttr.includes("\n")) {
    return rawAttr.trim();
  }
  // Collapse multi-line `#[cfg(...)]` into a single header-safe line while
  // keeping string literals verbatim.
  let out = "";
  let i = 0;
  while (i < rawAttr.length) {
    const ch = rawAttr[i];
    if (ch === "/" && rawAttr[i + 1] === "/") {
      const nl = rawAttr.indexOf("\n", i + 2);
      i = nl < 0 ? rawAttr.length : nl + 1;
      continue;
    }
    if (ch === "/" && rawAttr[i + 1] === "*") {
      i = skipRustBlockComment(rawAttr, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(rawAttr, i);
      if (end >= 0) {
        out += rawAttr.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(rawAttr, i);
      out += rawAttr.slice(i, end);
      i = end;
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < rawAttr.length && /\s/.test(rawAttr[i])) {
        i += 1;
      }
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",")
    .replace(/,\s*\)/g, ")")
    .trim();
}

/** Extract all leading `#[cfg(...)]` attributes directly attached to the Rust
 *  declaration at `defLine0` (never matching `#[cfg_attr(...)]`, inner
 *  `#![...]`, comments, or attributes inside a single-line body). */
export function extractRustLeadingCfgAttributes(
  lines: readonly string[],
  defLine0: number,
  rangeStart0: number,
): string[] {
  if (lines.length === 0) {
    return [];
  }
  const maxIdx = lines.length - 1;
  const clampedDef = Math.min(maxIdx, Math.max(0, defLine0));
  const clampedRangeStart = Math.min(clampedDef, Math.max(0, rangeStart0));
  const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
  const head0 = declarationHeadLine(getLine, clampedRangeStart, clampedDef, []);
  const runStart0 = attachRunStart(getLine, head0, []);

  const scanLeading = (startLine0: number): { cfgs: string[]; reachedHead: boolean } => {
    const chunkLines = lines.slice(startLine0, head0 + 1);
    const text = chunkLines.join("\n");
    const headStartOffset =
      head0 > startLine0 ? chunkLines.slice(0, head0 - startLine0).join("\n").length + 1 : 0;
    const cfgs: string[] = [];
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "/") {
        const nl = text.indexOf("\n", i + 2);
        i = nl < 0 ? text.length : nl + 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        i = skipRustBlockComment(text, i);
        continue;
      }
      if (ch === "#") {
        const attrEnd = skipRustOuterAttribute(text, i);
        if (attrEnd > i) {
          const rawAttr = text.slice(i, attrEnd);
          if (isRustCfgAttribute(rawAttr)) {
            cfgs.push(normalizeRustCfgAttr(rawAttr));
          }
          i = attrEnd;
          continue;
        }
        // Crate/module inner attributes (`#![...]`) precede item attributes
        // without blank lines; skip them and discard any earlier attrs.
        const innerEnd = skipRustInnerAttribute(text, i);
        if (innerEnd > i) {
          cfgs.length = 0;
          i = innerEnd;
          continue;
        }
      }
      // Reached the first non-trivia, non-attribute declaration token.
      return { cfgs, reachedHead: i >= headStartOffset };
    }
    return { cfgs, reachedHead: true };
  };

  if (clampedRangeStart < runStart0) {
    const wider = scanLeading(clampedRangeStart);
    if (wider.reachedHead) {
      return wider.cfgs;
    }
  }
  const fromRun = scanLeading(runStart0);
  if (fromRun.reachedHead) {
    return fromRun.cfgs;
  }
  if (clampedRangeStart > runStart0) {
    return scanLeading(clampedRangeStart).cfgs;
  }
  return fromRun.cfgs;
}

interface ScannedRustBlock {
  kind: "impl" | "module" | "macro";
  header: string;
  depth: number;
  openLine0: number;
  openCol0: number;
  cfgs: string[];
}

const RUST_INNER_DECL_KEYWORDS = new Set([
  "fn",
  "struct",
  "enum",
  "trait",
  "type",
  "const",
  "static",
  "macro_rules",
]);

/** Normalize a Rust `impl` or `mod` container header to a canonical identity so
 *  distinct trait impls (`Display` vs `Debug`, `From<u32>` vs `From<String>`,
 *  inherent vs trait) never falsely merge as `#[cfg]` variants. */
function normalizeRustContainerHeader(kind: "impl" | "module", raw: string): string {
  const cleaned = stripRustComments(raw).replace(/\s+/g, " ").trim();
  if (kind === "module") {
    const modMatch = /\bmod\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(cleaned);
    if (modMatch !== null) {
      return `mod ${modMatch[1]}`;
    }
    return cleaned.length > 0 ? `mod ${cleaned}` : "mod";
  }
  let rest = cleaned.replace(/^(?:(?:unsafe|default)\s+)*impl\b/, "").trim();
  // Strip impl-level generic binder (`impl<T: Clone> ...`) while preserving
  // trait and target type arguments (`From<u32>`, `Store<String>`).
  if (rest.startsWith("<")) {
    let angle = 0;
    let i = 0;
    for (; i < rest.length; i++) {
      const ch = rest[i];
      if (ch === "<") {
        angle += 1;
      } else if (ch === ">" && rest[i - 1] !== "-" && rest[i - 1] !== "=") {
        angle -= 1;
        if (angle === 0) {
          i += 1;
          break;
        }
      }
    }
    if (angle === 0) {
      rest = rest.slice(i).trim();
    }
  }
  // Drop trailing top-level `where` clause without losing trait or target identity.
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0 && rest[i - 1] !== "-" && rest[i - 1] !== "=") angle -= 1;
    else if (
      paren === 0 &&
      bracket === 0 &&
      angle === 0 &&
      rest.startsWith("where", i) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(rest[i - 1])) &&
      (i + 5 >= rest.length || !/[A-Za-z0-9_]/.test(rest[i + 5]))
    ) {
      rest = rest.slice(0, i).trim();
      break;
    }
  }
  const normalized = rest
    .replace(/\s*::\s*/g, "::")
    .replace(/<\s+/g, "<")
    .replace(/\s+>/g, ">")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\[\s+/g, "[")
    .replace(/\s+\]/g, "]")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? `impl ${normalized}` : "impl";
}

/** Match a Rust brace-delimited macro invocation head `[::]<ident>(::<ident>)*! {`
 *  starting at `startIdx` (excluding `macro_rules!`). Returns the index of `{`
 *  when matched, or `undefined` otherwise. */
function matchRustBraceMacroHead(text: string, startIdx: number): number | undefined {
  const skipTrivia = (pos: number): number => {
    let p = pos;
    while (p < text.length) {
      const ch = text[p];
      if (/\s/.test(ch)) {
        p += 1;
        continue;
      }
      if (ch === "/" && text[p + 1] === "/") {
        const nl = text.indexOf("\n", p + 2);
        if (nl < 0) {
          return text.length;
        }
        p = nl + 1;
        continue;
      }
      if (ch === "/" && text[p + 1] === "*") {
        p = skipRustBlockComment(text, p);
        continue;
      }
      break;
    }
    return p;
  };

  const readSeg = (pos: number): { seg: string; end: number } | undefined => {
    if (pos >= text.length || !/[A-Za-z_]/.test(text[pos])) {
      return undefined;
    }
    let end = pos + 1;
    while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
      end += 1;
    }
    return { seg: text.slice(pos, end), end };
  };

  let p = startIdx;
  if (text[p] === ":" && text[p + 1] === ":") {
    p = skipTrivia(p + 2);
  }
  const first = readSeg(p);
  if (first === undefined) {
    return undefined;
  }
  let segCount = 1;
  let lastSeg = first.seg;
  p = skipTrivia(first.end);

  while (p + 1 < text.length && text[p] === ":" && text[p + 1] === ":") {
    p = skipTrivia(p + 2);
    const next = readSeg(p);
    if (next === undefined) {
      return undefined;
    }
    segCount += 1;
    lastSeg = next.seg;
    p = skipTrivia(next.end);
  }

  if (segCount === 1 && lastSeg === "macro_rules") {
    return undefined;
  }
  if (p >= text.length || text[p] !== "!") {
    return undefined;
  }
  p = skipTrivia(p + 1);
  return p < text.length && text[p] === "{" ? p : undefined;
}

/** Brace-balanced scanner returning all enclosing `impl ... { ... }`,
 *  `mod ... { ... }`, and brace-delimited wrapper-macro blocks (with their
 *  headers and `#[cfg(...)]` attributes) active at `(targetLine0, targetCol0?)`. */
function findEnclosingRustBlocks(
  lines: readonly string[],
  targetLine0: number,
  targetCol0?: number,
): ScannedRustBlock[] {
  if (lines.length === 0 || targetLine0 < 0) {
    return [];
  }
  const text = lines.join("\n");
  const target = Math.min(lines.length - 1, targetLine0);
  let line0 = 0;
  let col0 = 0;
  let braceDepth = 0;
  const pendingCfgsByDepth = new Map<number, string[]>();
  const atItemStartByDepth = new Map<number, boolean>();
  let allowPubVis = false;
  let awaitingBlock: { kind: "impl" | "module" | "macro"; depth: number; cfgs: string[]; headerStart: number } | undefined;
  const activeBlocks: ScannedRustBlock[] = [];

  const isAtItemStart = (): boolean => atItemStartByDepth.get(braceDepth) ?? true;

  const advancePos = (from: number, to: number): void => {
    for (let k = from; k < to; k++) {
      if (text[k] === "\n") {
        line0 += 1;
        col0 = 0;
      } else {
        col0 += 1;
      }
    }
  };

  let i = 0;
  while (i < text.length) {
    if (line0 > target) {
      return activeBlocks;
    }
    if (line0 === target && targetCol0 !== undefined && col0 >= targetCol0) {
      return activeBlocks;
    }
    const ch = text[i];
    if (ch === "\n") {
      line0 += 1;
      col0 = 0;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      col0 += 1;
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      line0 += 1;
      col0 = 0;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = skipRustBlockComment(text, i);
      advancePos(i, end);
      i = end;
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        allowPubVis = false;
        advancePos(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(text, i);
      allowPubVis = false;
      advancePos(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        allowPubVis = false;
        advancePos(i, i + m[0].length);
        i += m[0].length;
        continue;
      }
    }
    if (ch === "#") {
      const attrEnd = skipRustOuterAttribute(text, i);
      if (attrEnd > i) {
        allowPubVis = false;
        const rawAttr = text.slice(i, attrEnd);
        if (isRustCfgAttribute(rawAttr)) {
          const list = pendingCfgsByDepth.get(braceDepth) ?? [];
          list.push(normalizeRustCfgAttr(rawAttr));
          pendingCfgsByDepth.set(braceDepth, list);
        }
        advancePos(i, attrEnd);
        i = attrEnd;
        continue;
      }
      const innerEnd = skipRustInnerAttribute(text, i);
      if (innerEnd > i) {
        allowPubVis = false;
        pendingCfgsByDepth.delete(braceDepth);
        advancePos(i, innerEnd);
        i = innerEnd;
        continue;
      }
    }
    if (ch === "(" && awaitingBlock === undefined && allowPubVis) {
      const end = skipRustDelimited(text, i, "(", ")");
      allowPubVis = false;
      advancePos(i, end);
      i = end;
      continue;
    }
    if ((ch === "(" || ch === "[") && awaitingBlock !== undefined && awaitingBlock.depth === braceDepth) {
      const end = skipRustDelimited(text, i, ch, ch === "(" ? ")" : "]");
      allowPubVis = false;
      advancePos(i, end);
      i = end;
      continue;
    }
    if (ch === "<" && awaitingBlock !== undefined && awaitingBlock.depth === braceDepth) {
      const end = skipRustAngleBrackets(text, i);
      allowPubVis = false;
      advancePos(i, end);
      i = end;
      continue;
    }
    if (
      awaitingBlock === undefined &&
      isAtItemStart() &&
      ((ch === ":" && text[i + 1] === ":") || /[A-Za-z_]/.test(ch))
    ) {
      const macroBraceIdx = matchRustBraceMacroHead(text, i);
      if (macroBraceIdx !== undefined) {
        allowPubVis = false;
        const pending = pendingCfgsByDepth.get(braceDepth) ?? [];
        pendingCfgsByDepth.delete(braceDepth);
        awaitingBlock = {
          kind: "macro",
          depth: braceDepth,
          cfgs: pending,
          headerStart: i,
        };
        atItemStartByDepth.set(braceDepth, false);
        advancePos(i, macroBraceIdx);
        i = macroBraceIdx;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      const word = text.slice(i, j);
      if (
        line0 === target &&
        targetCol0 === undefined &&
        awaitingBlock === undefined &&
        RUST_INNER_DECL_KEYWORDS.has(word)
      ) {
        return activeBlocks;
      }
      allowPubVis = false;
      if (awaitingBlock === undefined) {
        if (isAtItemStart()) {
          if (word === "impl" || word === "mod") {
            const pending = pendingCfgsByDepth.get(braceDepth) ?? [];
            pendingCfgsByDepth.delete(braceDepth);
            awaitingBlock = {
              kind: word === "impl" ? "impl" : "module",
              depth: braceDepth,
              cfgs: pending,
              headerStart: i,
            };
            atItemStartByDepth.set(braceDepth, false);
          } else if (word === "pub") {
            allowPubVis = true;
          } else if (word !== "unsafe" && word !== "default") {
            pendingCfgsByDepth.delete(braceDepth);
            atItemStartByDepth.set(braceDepth, false);
          }
        } else {
          pendingCfgsByDepth.delete(braceDepth);
        }
      }
      advancePos(i, j);
      i = j;
      continue;
    }
    if (ch === "{") {
      allowPubVis = false;
      if (awaitingBlock !== undefined && awaitingBlock.depth === braceDepth) {
        activeBlocks.push({
          kind: awaitingBlock.kind,
          header: text.slice(awaitingBlock.headerStart, i).trim(),
          depth: braceDepth,
          openLine0: line0,
          openCol0: col0,
          cfgs: awaitingBlock.cfgs,
        });
        awaitingBlock = undefined;
      }
      pendingCfgsByDepth.delete(braceDepth);
      atItemStartByDepth.set(braceDepth, false);
      braceDepth += 1;
      atItemStartByDepth.set(braceDepth, true);
      col0 += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      allowPubVis = false;
      if (
        line0 === target &&
        targetCol0 === undefined &&
        activeBlocks.length > 0 &&
        activeBlocks[activeBlocks.length - 1].depth === braceDepth - 1 &&
        activeBlocks[activeBlocks.length - 1].openLine0 === target
      ) {
        return activeBlocks;
      }
      atItemStartByDepth.delete(braceDepth);
      braceDepth = Math.max(0, braceDepth - 1);
      while (activeBlocks.length > 0 && activeBlocks[activeBlocks.length - 1].depth >= braceDepth) {
        activeBlocks.pop();
      }
      if (awaitingBlock !== undefined && awaitingBlock.depth >= braceDepth) {
        awaitingBlock = undefined;
      }
      pendingCfgsByDepth.delete(braceDepth);
      atItemStartByDepth.set(braceDepth, true);
      col0 += 1;
      i += 1;
      continue;
    }
    if (ch === ";") {
      allowPubVis = false;
      if (awaitingBlock !== undefined && awaitingBlock.depth === braceDepth) {
        awaitingBlock = undefined;
      }
      pendingCfgsByDepth.delete(braceDepth);
      atItemStartByDepth.set(braceDepth, true);
      col0 += 1;
      i += 1;
      continue;
    }
    allowPubVis = false;
    if (awaitingBlock === undefined) {
      pendingCfgsByDepth.delete(braceDepth);
      atItemStartByDepth.set(braceDepth, false);
    }
    col0 += 1;
    i += 1;
  }
  return activeBlocks;
}

/** Brace-balanced scanner finding `#[cfg(...)]` attributes on enclosing
 *  `impl ... { ... }` or `mod ... { ... }` blocks around `(targetLine0, targetCol0?)`. */
export function findEnclosingRustBlockCfgs(
  lines: readonly string[],
  targetLine0: number,
  targetCol0?: number,
): string[] {
  return findEnclosingRustBlocks(lines, targetLine0, targetCol0).flatMap((b) => b.cfgs);
}

function collectRustCfgVariantArms(
  lines: readonly string[],
  resolvedTargets: readonly AmbiguousResolvedTarget[],
): Array<{ target: AmbiguousResolvedTarget["target"]; cfgs: string[] }> | undefined {
  if (resolvedTargets.length < 2) {
    return undefined;
  }
  const sharedSymbol = resolvedTargets[0].target.symbol;
  const sharedKind = resolvedTargets[0].target.kind;
  const implIdentityFor = (entry: AmbiguousResolvedTarget): string => {
    const diskHeader = extractRustImplDiskHeader(
      lines,
      entry.target.defLine - 1,
      entry.target.rangeStartLine - 1,
      entry.target.rangeEndLine - 1,
    );
    return normalizeRustContainerHeader("impl", diskHeader ?? entry.target.symbol);
  };
  const sharedImplIdentity = sharedKind === "impl" ? implIdentityFor(resolvedTargets[0]) : undefined;
  if (
    !resolvedTargets.every((entry) =>
      sharedKind === "impl"
        ? entry.target.kind === "impl" && implIdentityFor(entry) === sharedImplIdentity
        : entry.target.symbol === sharedSymbol && entry.target.kind === sharedKind,
    )
  ) {
    return undefined;
  }

  let sharedLspIdentity: string | undefined;
  let sharedSourceIdentity: string | undefined;
  const arms: Array<{ target: AmbiguousResolvedTarget["target"]; cfgs: string[] }> = [];
  for (const entry of resolvedTargets) {
    const target = entry.target;
    const lspBlocks = entry.enclosingRustBlocks ?? [];
    const sourceBlocks = findEnclosingRustBlocks(lines, target.defLine - 1, target.cursor.character);
    const sourceContainerBlocks = sourceBlocks.filter(
      (blk): blk is ScannedRustBlock & { kind: "impl" | "module" } => blk.kind !== "macro",
    );
    const macroCfgs = sourceBlocks.filter((blk) => blk.kind === "macro").flatMap((blk) => blk.cfgs);

    // Every candidate must belong to the exact same canonical enclosing Rust
    // container/trait chain so distinct trait impls (`Display` vs `Debug`,
    // `From<u32>` vs `From<String>`, inherent vs trait) refuse as ambiguous.
    const lspIdentity = lspBlocks
      .map((blk) => normalizeRustContainerHeader(blk.kind, blk.rawName ?? ""))
      .join("\u0000");
    const sourceIdentity = sourceContainerBlocks
      .map((blk) => normalizeRustContainerHeader(blk.kind, blk.header))
      .join("\u0000");
    if (sharedLspIdentity === undefined) {
      sharedLspIdentity = lspIdentity;
      sharedSourceIdentity = sourceIdentity;
    } else if (lspIdentity !== sharedLspIdentity || sourceIdentity !== sharedSourceIdentity) {
      return undefined;
    }

    const sourceContainerCfgs = sourceContainerBlocks.flatMap((b) => b.cfgs);
    let containerCfgs: string[];
    if (sourceContainerBlocks.length >= lspBlocks.length && sourceContainerBlocks.length > 0) {
      // Source-scanned blocks preserve exact column boundaries for same-line
      // nested containers (`mod m { #[cfg(...)] impl Foo { ... } }`), where
      // line-based attribute lookback on `lspBlocks` would re-read outer cfgs.
      containerCfgs = sourceContainerCfgs;
    } else if (lspBlocks.length > 0) {
      containerCfgs = [];
      for (const blk of lspBlocks) {
        containerCfgs.push(...extractRustLeadingCfgAttributes(lines, blk.defLine0, blk.effStartLine0));
      }
      if (containerCfgs.length === 0) {
        containerCfgs = sourceContainerCfgs;
      }
    } else {
      containerCfgs = sourceContainerCfgs;
    }
    const enclosingCfgs = [...new Set([...containerCfgs, ...macroCfgs])];

    const defLine0 = target.defLine - 1;
    const innermost = sourceBlocks.length > 0 ? sourceBlocks[sourceBlocks.length - 1] : undefined;
    const ownCfgs =
      innermost !== undefined && innermost.openLine0 === defLine0
        ? extractRustLeadingCfgAttributes(
            [(lines[defLine0] ?? "").slice(innermost.openCol0 + 1)],
            0,
            0,
          )
        : extractRustLeadingCfgAttributes(lines, defLine0, target.rangeStartLine - 1);
    const cfgs = [...new Set([...enclosingCfgs, ...ownCfgs])];
    if (cfgs.length === 0) {
      return undefined;
    }
    arms.push({ target, cfgs });
  }
  return arms;
}

/** Return `true` when `resolvedTargets` in a single Rust file are valid
 *  `#[cfg(...)]`-gated variants of the same symbol or normalized `impl` block
 *  that `bodyWithExtractor` merges into `variants[]`. */
export function canMergeRustCfgTargets(
  lines: readonly string[],
  resolvedTargets: readonly AmbiguousResolvedTarget[],
): boolean {
  return collectRustCfgVariantArms(lines, resolvedTargets) !== undefined;
}

function resolveRustCfgVariants(
  lines: readonly string[],
  canonFile: string,
  resolvedTargets: readonly AmbiguousResolvedTarget[],
  noDoc: boolean,
  maxLines: number,
  context: number,
  imports: ImportsSlice | undefined,
): BodyResult | undefined {
  const arms = collectRustCfgVariantArms(lines, resolvedTargets);
  if (arms === undefined) {
    return undefined;
  }
  const sharedSymbol = resolvedTargets[0].target.symbol;
  const built: Array<{ kind: OutlineSymbolKind; variant: BodyVariant }> = [];
  for (const { target, cfgs } of arms) {
    const sliced = computeSymbolBodySpan(lines, {
      symbol: target.symbol,
      defLine: target.defLine,
      rangeStartLine: target.rangeStartLine,
      rangeEndLine: target.rangeEndLine,
      isCallable: target.isCallable,
      languageId: "rust",
      noDoc,
      maxLines,
      context,
    });
    built.push({
      kind: target.kind,
      variant: {
        cfg: cfgs.join(" "),
        startLine: sliced.startLine,
        endLine: sliced.endLine,
        ...(sliced.symbolStartLine !== undefined ? { symbolStartLine: sliced.symbolStartLine } : {}),
        ...(sliced.symbolEndLine !== undefined ? { symbolEndLine: sliced.symbolEndLine } : {}),
        defLine: sliced.defLine,
        totalSymbolLines: sliced.totalSymbolLines,
        truncated: sliced.truncated,
        ...(sliced.truncated ? { truncatedBy: "max-lines" as const } : {}),
        body: sliced.body,
      },
    });
  }

  built.sort(
    (a, b) =>
      (a.variant.symbolStartLine ?? a.variant.startLine) - (b.variant.symbolStartLine ?? b.variant.startLine) ||
      a.variant.defLine - b.variant.defLine ||
      (a.variant.symbolEndLine ?? a.variant.endLine) - (b.variant.symbolEndLine ?? b.variant.endLine),
  );
  const variants = built.map((b) => b.variant);
  const first = variants[0];
  const anyTruncated = variants.some((v) => v.truncated);
  return {
    symbol: sharedSymbol,
    kind: built[0].kind,
    file: canonFile,
    languageId: "rust",
    startLine: first.startLine,
    endLine: first.endLine,
    ...(first.symbolStartLine !== undefined ? { symbolStartLine: first.symbolStartLine } : {}),
    ...(first.symbolEndLine !== undefined ? { symbolEndLine: first.symbolEndLine } : {}),
    defLine: first.defLine,
    totalSymbolLines: variants.reduce((sum, v) => sum + v.totalSymbolLines, 0),
    truncated: anyTruncated,
    ...(anyTruncated ? { truncatedBy: "max-lines" as const } : {}),
    body: first.body,
    ...(imports !== undefined ? { imports } : {}),
    variants,
  };
}

// ---------------------------------------------------------------------------
// Rust macro-declared symbol fallback (`pub use` parsing lives in rustReexports.ts)
// ---------------------------------------------------------------------------

export interface RustMacroDeclaredSpan {
  macroName: string;
  symbolName: string;
  /** 0-based start line of the macro invocation. */
  startLine0: number;
  /** 0-based inclusive end line of the macro invocation. */
  endLine0: number;
  /** Enclosing inline `mod` names (empty at file top level). */
  containers: string[];
}

function buildBodyLineStarts(lines: readonly string[]): number[] {
  const starts = new Array<number>(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = offset;
    offset += lines[i].length + 1;
  }
  return starts;
}

function bodyLineIndexAt(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function skipRustBodyTrivia(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    break;
  }
  return i;
}

function readRustBodyIdent(text: string, pos: number): { ident: string; start: number; end: number } | undefined {
  let i = pos;
  if (text[i] === "r" && text[i + 1] === "#" && /[A-Za-z_]/.test(text[i + 2] ?? "")) {
    const start = i;
    i += 2;
    let end = i + 1;
    while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
      end += 1;
    }
    return { ident: text.slice(i, end), start, end };
  }
  if (!/[A-Za-z_]/.test(text[i] ?? "")) {
    return undefined;
  }
  let end = i + 1;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
    end += 1;
  }
  return { ident: text.slice(i, end), start: i, end };
}

function escapeRegExpBody(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function macroArgsDeclareSymbol(rawArgs: string, symName: string): boolean {
  const scrubbed = stripRustCommentsAndStrings(rawArgs);
  // 1. Explicit item keyword inside macro args: `pub struct CustomId`, `enum Foo`,
  //    `pub static ref BAR`, etc.
  const escaped = escapeRegExpBody(symName);
  const explicitRe = new RegExp(
    `(?:^|[\\s;(,{])(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:struct|enum|union|trait|type|const|static(?:\\s+ref)?|fn|mod)\\s+${escaped}\\b`,
  );
  if (explicitRe.test(scrubbed)) {
    return true;
  }

  // 2. Positional first identifier (after optional leading attributes & `pub(...)`):
  //    `monotonic_seq!(LogSegmentSeq, u64);`, `newtype!(pub MyId, u64);`.
  let pos = 0;
  for (;;) {
    pos = skipRustBodyTrivia(scrubbed, pos);
    if (scrubbed[pos] === "#") {
      const end = skipRustOuterAttribute(scrubbed, pos);
      if (end > pos) {
        pos = end;
        continue;
      }
    }
    break;
  }
  let tok = readRustBodyIdent(scrubbed, pos);
  if (tok !== undefined && tok.ident === "pub") {
    let afterPub = skipRustBodyTrivia(scrubbed, tok.end);
    if (scrubbed[afterPub] === "(") {
      afterPub = skipRustBodyTrivia(scrubbed, skipRustDelimited(scrubbed, afterPub, "(", ")"));
    }
    tok = readRustBodyIdent(scrubbed, afterPub);
  }
  if (tok !== undefined && tok.ident === symName) {
    const after = skipRustBodyTrivia(scrubbed, tok.end);
    const nextCh = scrubbed[after];
    if (nextCh !== "!" && (nextCh === undefined || /[,;:=({<]/.test(nextCh))) {
      return true;
    }
  }
  return false;
}

/** Find item-level Rust macro invocations declaring `symName` (at top level or
 *  inside inline `mod` blocks, skipping `macro_rules!` definitions, function /
 *  impl bodies, comments, and strings). */
export function findRustMacroDeclaredSymbols(
  lines: readonly string[],
  symName: string,
  containers: readonly string[] = [],
): RustMacroDeclaredSpan[] {
  if (lines.length === 0 || symName.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  const lineStarts = buildBodyLineStarts(lines);
  const out: RustMacroDeclaredSpan[] = [];

  // Track brace stack: only `mod` frames permit nested item-level macros;
  // `fn`/`impl`/`struct`/etc. frames mark non-item interiors.
  const braceStack: Array<{ isMod: boolean; modName?: string }> = [];
  let awaitingModName: string | undefined;
  let atItemStart = true;
  let i = 0;

  const isInItemScope = (): boolean => braceStack.every((frame) => frame.isMod);
  const currentContainers = (): string[] =>
    braceStack.filter((f) => f.isMod && f.modName !== undefined).map((f) => f.modName!);

  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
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
        atItemStart = false;
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      atItemStart = false;
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        atItemStart = false;
        i += m[0].length;
        continue;
      }
    }
    if (ch === "#") {
      const outerEnd = skipRustOuterAttribute(text, i);
      if (outerEnd > i) {
        i = outerEnd;
        continue;
      }
      const innerEnd = skipRustInnerAttribute(text, i);
      if (innerEnd > i) {
        i = innerEnd;
        continue;
      }
    }
    if (ch === "{") {
      if (awaitingModName !== undefined && isInItemScope()) {
        braceStack.push({ isMod: true, modName: awaitingModName });
        awaitingModName = undefined;
        atItemStart = true;
      } else {
        braceStack.push({ isMod: false });
        awaitingModName = undefined;
        atItemStart = false;
      }
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceStack.pop();
      awaitingModName = undefined;
      atItemStart = isInItemScope();
      i += 1;
      continue;
    }
    if (ch === ";") {
      awaitingModName = undefined;
      atItemStart = isInItemScope();
      i += 1;
      continue;
    }

    // Support Rust 2018+ leading-`::` absolute macro paths (`::dep::mk!(Foo, u64);`).
    const macroStartPos = i;
    let leadingColonColon = false;
    let tok: { ident: string; start: number; end: number } | undefined;
    if (isInItemScope() && atItemStart && ch === ":" && text[i + 1] === ":") {
      const segPos = skipRustBodyTrivia(text, i + 2);
      tok = readRustBodyIdent(text, segPos);
      leadingColonColon = tok !== undefined;
    } else {
      tok = readRustBodyIdent(text, i);
    }
    if (tok !== undefined) {
      if (isInItemScope() && atItemStart) {
        if (!leadingColonColon && tok.ident === "pub") {
          let afterPub = skipRustBodyTrivia(text, tok.end);
          if (text[afterPub] === "(") {
            afterPub = skipRustDelimited(text, afterPub, "(", ")");
          }
          i = afterPub;
          continue;
        }
        if (!leadingColonColon && tok.ident === "mod") {
          const namePos = skipRustBodyTrivia(text, tok.end);
          const nameTok = readRustBodyIdent(text, namePos);
          if (nameTok !== undefined) {
            awaitingModName = nameTok.ident;
            i = nameTok.end;
            atItemStart = false;
            continue;
          }
        }
        // Check for item-level macro invocation `[::]<path> ! <delim>` (excluding `macro_rules!`).
        let cur = tok.end;
        let lastMacroIdent = tok.ident;
        let isMacroRules = !leadingColonColon && tok.ident === "macro_rules";
        while (cur < text.length) {
          const next = skipRustBodyTrivia(text, cur);
          if (text[next] === ":" && text[next + 1] === ":") {
            const segPos = skipRustBodyTrivia(text, next + 2);
            const seg = readRustBodyIdent(text, segPos);
            if (seg === undefined) {
              break;
            }
            lastMacroIdent = seg.ident;
            isMacroRules = false;
            cur = seg.end;
            continue;
          }
          cur = next;
          break;
        }
        if (text[cur] === "!") {
          let afterBang = skipRustBodyTrivia(text, cur + 1);
          if (isMacroRules) {
            // Skip `macro_rules! name { ... }` definition completely.
            const defName = readRustBodyIdent(text, afterBang);
            if (defName !== undefined) {
              afterBang = skipRustBodyTrivia(text, defName.end);
            }
          }
          const openCh = text[afterBang];
          const closeCh = openCh === "(" ? ")" : openCh === "[" ? "]" : openCh === "{" ? "}" : undefined;
          if (closeCh !== undefined) {
            const closeEnd = skipRustDelimited(text, afterBang, openCh, closeCh);
            let stmtEndPos = closeEnd - 1;
            let nextPos = closeEnd;
            const maybeSemi = skipRustBodyTrivia(text, closeEnd);
            if (text[maybeSemi] === ";") {
              stmtEndPos = maybeSemi;
              nextPos = maybeSemi + 1;
            }
            if (!isMacroRules) {
              const argsText = text.slice(afterBang + 1, Math.max(afterBang + 1, closeEnd - 1));
              const activeContainers = currentContainers();
              const containerMatches =
                containers.length === 0 ||
                (activeContainers.length >= containers.length &&
                  containers.every((c, idx) => activeContainers[activeContainers.length - containers.length + idx] === c));
              if (containerMatches && macroArgsDeclareSymbol(argsText, symName)) {
                out.push({
                  macroName: lastMacroIdent,
                  symbolName: symName,
                  startLine0: bodyLineIndexAt(lineStarts, macroStartPos),
                  endLine0: bodyLineIndexAt(lineStarts, stmtEndPos),
                  containers: activeContainers,
                });
              }
            }
            i = nextPos;
            atItemStart = true;
            continue;
          }
        }
      }
      atItemStart = false;
      i = tok.end;
      continue;
    }

    atItemStart = false;
    i += 1;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Body `--budget <tokens>` truncation helpers (single & batch)
// ---------------------------------------------------------------------------

export interface ApplyBodyBudgetOptions {
  /** True when `--raw` formatting omits `NN | ` line-number prefixes. */
  raw?: boolean;
  /** Display path used in the formatted header (defaults to `path.basename(result.file)`). */
  headerPath?: string;
  /** Display path for `reexportedFrom.file` (defaults to `path.basename(reexportedFrom.file)`). */
  reexportPath?: string;
  /** Optional 1-based requested `:line` for line-centered budget slicing. */
  anchorLine?: number;
  /** Optional `--context` radius to prioritize around `anchorLine` when budget-centering. */
  anchorContext?: number;
  /** Enforce strict `<= maxBytes` even on imports-omitted fast paths (used by batch capping). */
  strictMaxBytes?: boolean;
}

/** 1-line preamble emitted above numbered/raw code lines when line-centered
 *  slicing omitted lines above `startLine` to center on `anchoredLine`. */
export function formatCenteredPreamble(anchoredLine: number, defLine: number): string {
  return `... (lines omitted above; centered on L${anchoredLine}, defined at L${defLine})`;
}

function relativeDisplayPath(absPath: string, workspaceRoot?: string): string {
  if (workspaceRoot === undefined) {
    return path.basename(absPath);
  }
  const realFile = canonicalRoot(absPath);
  const realRoot = canonicalRoot(workspaceRoot);
  const rel = path.relative(realRoot, realFile);
  if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return path.basename(absPath);
}

function sliceToMaxUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  let end = 0;
  let bytes = 0;
  while (end < text.length) {
    const cp = text.codePointAt(end)!;
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + cpBytes > maxBytes) {
      break;
    }
    bytes += cpBytes;
    end += step;
  }
  return end > 0 ? text.slice(0, end) : text.slice(0, text.codePointAt(0)! > 0xffff ? 2 : 1);
}

function formattedLineBytes(line: string, lineNumWidth: number, raw: boolean): number {
  const contentBytes = Buffer.byteLength(line, "utf8");
  if (raw) {
    return contentBytes;
  }
  return contentBytes + (line.length === 0 ? lineNumWidth + 2 : lineNumWidth + 3);
}

function formattedTextBytes(text: string, endLine: number, raw: boolean): number {
  if (text.length === 0) {
    return raw ? 0 : String(endLine).length + 2;
  }
  const srcLines = text.split("\n");
  const width = String(endLine).length;
  let total = Math.max(0, srcLines.length - 1);
  for (const line of srcLines) {
    total += formattedLineBytes(line, width, raw);
  }
  return total;
}

function sliceLinesToMaxBytes(
  srcLines: readonly string[],
  startLine: number,
  maxBytes: number,
  maxTotalBytes: number,
  raw: boolean,
): { body: string; endLine: number; usedBytes: number } {
  const fullEndLine = startLine + Math.max(0, srcLines.length - 1);
  const width = String(fullEndLine).length;
  const kept: string[] = [];
  let used = 0;
  for (const line of srcLines) {
    const lineCost = formattedLineBytes(line, width, raw);
    const cost = (kept.length > 0 ? 1 : 0) + lineCost;
    if (kept.length > 0 && used + cost > maxBytes) {
      break;
    }
    if (kept.length === 0 && lineCost > maxBytes) {
      const prefixBytes = raw ? 0 : width + 3;
      const contentBudget =
        maxBytes > prefixBytes
          ? maxBytes - prefixBytes
          : Math.max(1, Math.min(80, maxTotalBytes));
      const trimmedFirst = sliceToMaxUtf8Bytes(line, contentBudget);
      kept.push(trimmedFirst);
      used = formattedLineBytes(trimmedFirst, width, raw);
      break;
    }
    kept.push(line);
    used += cost;
  }
  return {
    body: kept.join("\n"),
    endLine: startLine + Math.max(0, kept.length - 1),
    usedBytes: used,
  };
}

function sliceLinesCenteredToMaxBytes(
  srcLines: readonly string[],
  startLine: number,
  anchorLine: number,
  maxBytes: number,
  raw: boolean,
  anchorContext = 0,
): { startLine: number; body: string; endLine: number; usedBytes: number } {
  const fullEndLine = startLine + Math.max(0, srcLines.length - 1);
  const width = String(fullEndLine).length;
  const anchorIdx = Math.max(0, Math.min(srcLines.length - 1, anchorLine - startLine));
  let lo = anchorIdx;
  let hi = anchorIdx;
  // Always keep the full verbatim anchor line intact (even under tiny budgets)
  // so `startLine <= anchorLine <= endLine` and `--raw` stays verbatim disk text.
  let usedBytes = formattedLineBytes(srcLines[anchorIdx] ?? "", width, raw);
  let aboveCount = 0;
  let belowCount = 0;

  const tryUp = (): boolean => {
    if (lo <= 0) {
      return false;
    }
    const cost = 1 + formattedLineBytes(srcLines[lo - 1], width, raw);
    if (usedBytes + cost > maxBytes) {
      return false;
    }
    lo -= 1;
    usedBytes += cost;
    aboveCount += 1;
    return true;
  };
  const tryDown = (): boolean => {
    if (hi >= srcLines.length - 1) {
      return false;
    }
    const cost = 1 + formattedLineBytes(srcLines[hi + 1], width, raw);
    if (usedBytes + cost > maxBytes) {
      return false;
    }
    hi += 1;
    usedBytes += cost;
    belowCount += 1;
    return true;
  };

  for (;;) {
    const canUp = lo > 0;
    const canDown = hi < srcLines.length - 1;
    if (!canUp && !canDown) {
      break;
    }
    let preferUp: boolean;
    if (anchorContext > 0 && (aboveCount < anchorContext || belowCount < anchorContext)) {
      preferUp = aboveCount < anchorContext && (belowCount >= anchorContext || aboveCount <= belowCount);
    } else {
      // ~40% above / ~60% below bias matching reading flow (2:3 ratio).
      preferUp = aboveCount * 3 < belowCount * 2;
    }
    const grew = preferUp ? tryUp() || tryDown() : tryDown() || tryUp();
    if (!grew) {
      break;
    }
  }

  return {
    startLine: startLine + lo,
    body: srcLines.slice(lo, hi + 1).join("\n"),
    endLine: startLine + hi,
    usedBytes,
  };
}

function truncateTextLinesToBudget(
  body: string,
  startLine: number,
  symbolStartLine: number | undefined,
  symbolEndLine: number | undefined,
  maxBytes: number,
  maxTotalBytes: number,
  raw: boolean,
): {
  startLine: number;
  body: string;
  endLine: number;
  symbolEndLine?: number;
  omitSymbolBounds?: boolean;
  usedBytes: number;
  didTruncate: boolean;
} {
  const srcLines = body.split("\n");
  const fullEndLine = startLine + Math.max(0, srcLines.length - 1);
  const fullBytes = formattedTextBytes(body, fullEndLine, raw);
  if (fullBytes <= maxBytes) {
    return {
      startLine,
      body,
      endLine: fullEndLine,
      ...(symbolEndLine !== undefined ? { symbolEndLine } : {}),
      usedBytes: fullBytes,
      didTruncate: false,
    };
  }
  const firstCut = sliceLinesToMaxBytes(srcLines, startLine, maxBytes, maxTotalBytes, raw);
  // If `--budget` cuts inside leading `--context` lines before the symbol even
  // starts, drop the leading context and re-slice from `symbolStartLine` so the
  // symbol itself is shown and `startLine === symbolStartLine <= symbolEndLine <= endLine`.
  if (symbolStartLine !== undefined && firstCut.endLine < symbolStartLine) {
    const offset = symbolStartLine - startLine;
    if (offset > 0 && offset < srcLines.length) {
      const symCut = sliceLinesToMaxBytes(srcLines.slice(offset), symbolStartLine, maxBytes, maxTotalBytes, raw);
      const clampedSymEnd =
        symbolEndLine !== undefined
          ? Math.max(symbolStartLine, Math.min(symbolEndLine, symCut.endLine))
          : undefined;
      return {
        startLine: symbolStartLine,
        body: symCut.body,
        endLine: symCut.endLine,
        ...(clampedSymEnd !== undefined ? { symbolEndLine: clampedSymEnd } : {}),
        usedBytes: symCut.usedBytes,
        didTruncate: true,
      };
    }
    return {
      startLine,
      body: firstCut.body,
      endLine: firstCut.endLine,
      omitSymbolBounds: true,
      usedBytes: firstCut.usedBytes,
      didTruncate: true,
    };
  }
  const clampedSymEnd =
    symbolStartLine !== undefined && symbolEndLine !== undefined
      ? Math.max(symbolStartLine, Math.min(symbolEndLine, firstCut.endLine))
      : undefined;
  return {
    startLine,
    body: firstCut.body,
    endLine: firstCut.endLine,
    ...(clampedSymEnd !== undefined ? { symbolEndLine: clampedSymEnd } : {}),
    usedBytes: firstCut.usedBytes,
    didTruncate: true,
  };
}

function budgetImportsSlice(
  imports: ImportsSlice,
  shownPath: string,
  remainingBytes: number,
  raw: boolean,
): { imports?: ImportsSlice; didTruncate: boolean } {
  const header = `--- imports (${shownPath}:${imports.startLine}-${imports.endLine}) ---`;
  const headerOverhead = 1 + Buffer.byteLength(header, "utf8") + 1;
  const fullBodyBytes = formattedTextBytes(imports.text, imports.endLine, raw);
  if (headerOverhead + fullBodyBytes <= remainingBytes) {
    return { imports, didTruncate: false };
  }
  const bodyBudget = remainingBytes - headerOverhead;
  if (bodyBudget <= 0) {
    return { imports: undefined, didTruncate: true };
  }
  const srcLines = imports.text.split("\n");
  const width = String(imports.endLine).length;
  const kept: string[] = [];
  let used = 0;
  for (const line of srcLines) {
    const lineCost = formattedLineBytes(line, width, raw);
    const cost = (kept.length > 0 ? 1 : 0) + lineCost;
    if (used + cost > bodyBudget) {
      break;
    }
    kept.push(line);
    used += cost;
  }
  if (kept.length === 0) {
    return { imports: undefined, didTruncate: true };
  }
  return {
    imports: {
      startLine: imports.startLine,
      endLine: imports.startLine + kept.length - 1,
      text: kept.join("\n"),
      truncated: true,
    },
    didTruncate: true,
  };
}

const BODY_IMPORTS_TRUNCATED_FOOTER =
  "... (imports truncated by --budget; use --max-lines 80 or fetch fewer targets)";
const BODY_IMPORTS_OMITTED_FOOTER =
  "... (imports omitted by --budget; fetch fewer targets or raise --budget)";

/** Exact truncation footer emitted by `formatBodyText` for a single-variant
 *  truncated `BodyResult`. Shared between budget accounting and text formatting
 *  so byte ceilings and rendered text cannot drift. */
function formatSingleTruncationFooter(
  shownPath: string,
  shown: number,
  totalSymbolLines: number,
  truncatedBy: BodyTruncationCause | undefined,
  importsTruncated: boolean | undefined,
  hasImports: boolean,
): string {
  if (truncatedBy === "budget") {
    if (shown < totalSymbolLines) {
      return `... (truncated by --budget: showing ${shown} of ${totalSymbolLines} lines; use ${shownPath}:<line> --max-lines 80 for another section or c80 outline ${shownPath} --match <re>)`;
    }
    if (importsTruncated === true) {
      return hasImports ? BODY_IMPORTS_TRUNCATED_FOOTER : BODY_IMPORTS_OMITTED_FOOTER;
    }
    return `... (truncated by --budget; use ${shownPath}:<line> --max-lines 80 or c80 outline ${shownPath} --match <re>)`;
  }
  return `... (truncated: showing ${shown} of ${totalSymbolLines} lines; re-run with --max-lines 0 for full body)`;
}

/** Exact per-variant truncation footer emitted by `formatBodyText` when
 *  `variant.truncated === true`. */
function formatVariantTruncationFooter(
  shownPath: string,
  variant: BodyVariant,
  parentTruncatedBy: BodyTruncationCause | undefined,
): string {
  const shown =
    (variant.symbolEndLine ?? variant.endLine) - (variant.symbolStartLine ?? variant.startLine) + 1;
  const byBudget = (variant.truncatedBy ?? parentTruncatedBy) === "budget";
  if (byBudget) {
    return shown < variant.totalSymbolLines
      ? `... (truncated by --budget: showing ${shown} of ${variant.totalSymbolLines} lines; use ${shownPath}:<line> --max-lines 80 for another section or c80 outline ${shownPath} --match <re>)`
      : `... (truncated by --budget; use ${shownPath}:<line> --max-lines 80 or c80 outline ${shownPath} --match <re>)`;
  }
  return `... (truncated: showing ${shown} of ${variant.totalSymbolLines} lines; re-run with --max-lines 0 for full body)`;
}

/** Upper-bound UTF-8 byte cost of the budget-truncation footer line(s) emitted
 *  by `formatBodyText` (including leading newline). Reserved only once an item
 *  overflows `maxBytes` so untruncated outputs never lose budget. */
function budgetTruncationFooterReserveBytes(shownPath: string, totalLines: number, maxVariants?: number): number {
  const maxDigits = Math.max(totalLines, 1);
  const bodyFooterA = `... (truncated by --budget: showing ${maxDigits} of ${maxDigits} lines; use ${shownPath}:<line> --max-lines 80 for another section or c80 outline ${shownPath} --match <re>)`;
  const bodyFooterB = BODY_IMPORTS_TRUNCATED_FOOTER;
  const bodyFooterB2 = BODY_IMPORTS_OMITTED_FOOTER;
  const bodyFooterC = `... (truncated by --budget; use ${shownPath}:<line> --max-lines 80 or c80 outline ${shownPath} --match <re>)`;
  let maxFooterBytes = Math.max(
    Buffer.byteLength(bodyFooterA, "utf8"),
    Buffer.byteLength(bodyFooterB, "utf8"),
    Buffer.byteLength(bodyFooterB2, "utf8"),
    Buffer.byteLength(bodyFooterC, "utf8"),
  );
  if (maxVariants !== undefined && maxVariants > 1) {
    const omittedVariantsFooter = `... (+${maxVariants} more #[cfg] variants omitted by --budget)`;
    maxFooterBytes += 1 + Buffer.byteLength(omittedVariantsFooter, "utf8");
  }
  return 1 + maxFooterBytes;
}

/** Cap a single `BodyResult` cleanly within `budgetTokens` (~4 UTF-8 bytes/token),
 *  accounting for header, line-number prefixes, and `--with-imports` payloads.
 *  `budgetTokens <= 0` returns `result` untouched. */
export function applyBodyBudget(
  result: BodyResult,
  budgetTokens: number,
  opts?: ApplyBodyBudgetOptions,
): BodyResult {
  if (!Number.isInteger(budgetTokens) || budgetTokens <= 0) {
    return result;
  }
  const maxBytes = budgetTokens * 4;
  const raw = opts?.raw === true;
  const shownPath = opts?.headerPath ?? path.basename(result.file);
  const reexportSuffix =
    result.reexportedFrom !== undefined
      ? ` (re-exported from ${opts?.reexportPath ?? path.basename(result.reexportedFrom.file)}:${result.reexportedFrom.line})`
      : "";
  const macroGenSuffix =
    result.macroGenerated !== undefined
      ? ` (generated via ${result.macroGenerated.macroName}! at L${result.macroGenerated.invocationStartLine}-L${result.macroGenerated.invocationEndLine})`
      : "";
  const dedupedNoteBytes =
    result.imports === undefined && result.importsDeduped === true
      ? 1 + Buffer.byteLength(`// imports for ${shownPath} shown above`, "utf8")
      : 0;

  if (result.variants !== undefined && result.variants.length > 1) {
    const origVariantCount = result.totalVariants ?? result.variants.length;
    const header = `${result.symbol} (${result.kind}, ${result.languageId}, ${origVariantCount} #[cfg] variants) in ${shownPath}${reexportSuffix}`;
    const headerBytes = Buffer.byteLength(header, "utf8") + 1;

    // Untruncated fit check without subtracting any truncation-footer reserve;
    // include exact rendered per-variant footers only for already-truncated variants.
    const existingOmittedVariants =
      result.totalVariants !== undefined ? Math.max(0, result.totalVariants - result.variants.length) : 0;
    const existingOmittedVariantsFooterBytes =
      existingOmittedVariants > 0
        ? 1 +
          Buffer.byteLength(
            `... (+${existingOmittedVariants} more #[cfg] ${existingOmittedVariants === 1 ? "variant" : "variants"} omitted by --budget)`,
            "utf8",
          )
        : 0;
    let fullVariantsBytesNoFooters = headerBytes + dedupedNoteBytes + existingOmittedVariantsFooterBytes;
    let existingVariantFootersBytes = 0;
    let budgetParentVariantFootersBytes = 0;
    let anyPreTruncatedVariant = false;
    let maxVariantTotalLines = result.totalSymbolLines;
    for (let i = 0; i < result.variants.length; i++) {
      const v = result.variants[i];
      const subHeader = `--- ${v.cfg} (${shownPath}:${v.startLine}-${v.endLine}) ---`;
      fullVariantsBytesNoFooters += (i > 0 ? 1 : 0) + Buffer.byteLength(subHeader, "utf8") + 1;
      fullVariantsBytesNoFooters += formattedTextBytes(v.body, v.endLine, raw);
      if (v.truncated) {
        anyPreTruncatedVariant = true;
        existingVariantFootersBytes +=
          1 + Buffer.byteLength(formatVariantTruncationFooter(shownPath, v, result.truncatedBy), "utf8");
        budgetParentVariantFootersBytes +=
          1 + Buffer.byteLength(formatVariantTruncationFooter(shownPath, v, "budget"), "utf8");
      }
      maxVariantTotalLines = Math.max(maxVariantTotalLines, v.totalSymbolLines, v.endLine - v.startLine + 1);
    }
    const existingTailFooterBytes =
      !anyPreTruncatedVariant &&
      existingOmittedVariants === 0 &&
      result.truncated &&
      result.truncatedBy === "budget" &&
      result.importsTruncated === true
        ? 1 +
          Buffer.byteLength(
            result.imports === undefined ? BODY_IMPORTS_OMITTED_FOOTER : BODY_IMPORTS_TRUNCATED_FOOTER,
            "utf8",
          )
        : 0;
    const fullVariantsBytes = fullVariantsBytesNoFooters + existingVariantFootersBytes + existingTailFooterBytes;
    if (fullVariantsBytes <= maxBytes) {
      if (result.imports === undefined) {
        return result;
      }
      const fullImpCheck = budgetImportsSlice(result.imports, shownPath, Math.max(0, maxBytes - fullVariantsBytes), raw);
      if (!fullImpCheck.didTruncate) {
        return result;
      }
      const partialTailFooterBytes =
        !anyPreTruncatedVariant && existingOmittedVariants === 0
          ? 1 + Buffer.byteLength(BODY_IMPORTS_TRUNCATED_FOOTER, "utf8")
          : 0;
      const partialImpAvail =
        maxBytes - fullVariantsBytesNoFooters - budgetParentVariantFootersBytes - partialTailFooterBytes;
      if (partialImpAvail > 0) {
        const partialImp = budgetImportsSlice(result.imports, shownPath, partialImpAvail, raw);
        if (partialImp.imports !== undefined) {
          return {
            ...result,
            imports: partialImp.imports,
            truncated: true,
            truncatedBy: "budget",
            importsTruncated: true,
          };
        }
      }
      const omittedTailFooterBytes =
        !anyPreTruncatedVariant && existingOmittedVariants === 0
          ? 1 + Buffer.byteLength(BODY_IMPORTS_OMITTED_FOOTER, "utf8")
          : 0;
      const variantsWithOmittedFooterBytes =
        fullVariantsBytesNoFooters + budgetParentVariantFootersBytes + omittedTailFooterBytes;
      if (
        variantsWithOmittedFooterBytes <= maxBytes ||
        (opts?.strictMaxBytes !== true &&
          maxBytes <= BODY_SHELL_SAFE_BYTES &&
          variantsWithOmittedFooterBytes <= BODY_SHELL_SAFE_BYTES)
      ) {
        const next: BodyResult = {
          ...result,
          truncated: true,
          truncatedBy: "budget",
          importsTruncated: true,
        };
        delete next.imports;
        return next;
      }
    }

    const truncFooterReserveBytes = budgetTruncationFooterReserveBytes(
      shownPath,
      maxVariantTotalLines,
      origVariantCount,
    );
    const rawVariantsAvailWithFooter = maxBytes - headerBytes - dedupedNoteBytes - truncFooterReserveBytes;
    const effectiveFooterReserve = rawVariantsAvailWithFooter > 0 ? truncFooterReserveBytes : 0;
    const keptVariants: BodyVariant[] = [];
    let remaining = maxBytes - headerBytes - dedupedNoteBytes - effectiveFooterReserve;
    let anyBudgetTruncated = false;

    for (const v of result.variants) {
      const subHeader = `--- ${v.cfg} (${shownPath}:${v.startLine}-${v.endLine}) ---`;
      const subHeaderBytes = (keptVariants.length > 0 ? 1 : 0) + Buffer.byteLength(subHeader, "utf8") + 1;
      const bodyAvail = remaining - subHeaderBytes;
      if (keptVariants.length > 0 && bodyAvail <= 0) {
        anyBudgetTruncated = true;
        break;
      }
      const vFullBytes = formattedTextBytes(v.body, v.endLine, raw);
      const vExistingFooterBytes = v.truncated
        ? 1 + Buffer.byteLength(formatVariantTruncationFooter(shownPath, v, "budget"), "utf8")
        : 0;
      if (vFullBytes + vExistingFooterBytes <= bodyAvail) {
        keptVariants.push(v);
        remaining -= subHeaderBytes + vFullBytes + vExistingFooterBytes;
        continue;
      }
      if (keptVariants.length > 0) {
        const firstLine = v.body.split("\n")[0] ?? "";
        const firstCost = formattedLineBytes(firstLine, String(v.endLine).length, raw);
        if (firstCost > bodyAvail) {
          anyBudgetTruncated = true;
          break;
        }
      }
      const cut = truncateTextLinesToBudget(
        v.body,
        v.startLine,
        v.symbolStartLine,
        v.symbolEndLine,
        bodyAvail,
        maxBytes,
        raw,
      );
      const nextVariant: BodyVariant = {
        ...v,
        startLine: cut.startLine,
        body: cut.body,
        endLine: cut.endLine,
        ...(cut.omitSymbolBounds
          ? {}
          : cut.symbolEndLine !== undefined
            ? { symbolEndLine: cut.symbolEndLine }
            : {}),
        truncated: true,
        truncatedBy: "budget",
      };
      if (cut.omitSymbolBounds) {
        delete nextVariant.symbolStartLine;
        delete nextVariant.symbolEndLine;
      }
      keptVariants.push(nextVariant);
      anyBudgetTruncated = true;
      remaining = Math.max(0, remaining - subHeaderBytes - cut.usedBytes);
      break;
    }

    const impBudgeted =
      result.imports !== undefined
        ? budgetImportsSlice(result.imports, shownPath, Math.max(0, remaining), raw)
        : { imports: undefined, didTruncate: false };
    const droppedVariants = keptVariants.length < result.variants.length;
    if (!anyBudgetTruncated && !droppedVariants && !impBudgeted.didTruncate) {
      return result;
    }

    const first = keptVariants[0] ?? result.variants[0];
    const next: BodyResult = {
      ...result,
      startLine: first.startLine,
      endLine: first.endLine,
      body: first.body,
      truncated: true,
      truncatedBy: "budget",
      totalVariants: origVariantCount,
      variants: keptVariants,
    };
    if (first.symbolStartLine !== undefined) {
      next.symbolStartLine = first.symbolStartLine;
    } else {
      delete next.symbolStartLine;
    }
    if (first.symbolEndLine !== undefined) {
      next.symbolEndLine = first.symbolEndLine;
    } else {
      delete next.symbolEndLine;
    }
    if (impBudgeted.didTruncate && !anyBudgetTruncated && !droppedVariants) {
      next.importsTruncated = true;
    } else {
      delete next.importsTruncated;
    }
    if (impBudgeted.imports !== undefined) {
      next.imports = impBudgeted.imports;
    } else {
      delete next.imports;
    }
    return next;
  }

  const header = `${result.symbol} (${result.kind}, ${result.languageId}) in ${shownPath}:${result.startLine}-${result.endLine}${reexportSuffix}${macroGenSuffix}`;
  const headerBytes = Buffer.byteLength(header, "utf8") + 1;
  const existingPreambleBytes =
    result.anchoredLine !== undefined
      ? Buffer.byteLength(formatCenteredPreamble(result.anchoredLine, result.defLine), "utf8") + 1
      : 0;
  const srcLines = result.body.split("\n");
  const fullEndLine = result.startLine + Math.max(0, srcLines.length - 1);
  const effectiveAnchor =
    opts?.anchorLine !== undefined && Number.isInteger(opts.anchorLine)
      ? opts.anchorLine
      : result.anchoredLine;

  // Keep the untruncated fit check free of footer reserve so outputs that fit
  // whole never lose budget; include the exact rendered footer when `result` is
  // already truncated (e.g. via `--max-lines`).
  const baseNonBodyBytes = headerBytes + dedupedNoteBytes + existingPreambleBytes;
  const fullBodyMaxBytes = maxBytes - baseNonBodyBytes;
  const fullBodyBytes = formattedTextBytes(result.body, fullEndLine, raw);
  const shownLines =
    (result.symbolEndLine ?? result.endLine) - (result.symbolStartLine ?? result.startLine) + 1;
  const existingFooterBytes = result.truncated
    ? 1 +
      Buffer.byteLength(
        formatSingleTruncationFooter(
          shownPath,
          shownLines,
          result.totalSymbolLines,
          result.truncatedBy,
          result.importsTruncated,
          result.imports !== undefined,
        ),
        "utf8",
      )
    : 0;
  if (fullBodyBytes + existingFooterBytes <= fullBodyMaxBytes) {
    if (result.imports === undefined) {
      return result;
    }
    const fullImpCheck = budgetImportsSlice(
      result.imports,
      shownPath,
      Math.max(0, fullBodyMaxBytes - fullBodyBytes - existingFooterBytes),
      raw,
    );
    if (!fullImpCheck.didTruncate) {
      return result;
    }
    // Body fits whole and only imports overflow: reserve the exact footer
    // `formatBodyText` will render once `truncatedBy` switches to `"budget"`
    // (including the longer `showing N of M lines` footer when `shown < total`),
    // falling through to body truncation whenever it would overflow the ceiling.
    const partialFooterReserve =
      1 +
      Buffer.byteLength(
        formatSingleTruncationFooter(shownPath, shownLines, result.totalSymbolLines, "budget", true, true),
        "utf8",
      );
    const partialImpAvail = fullBodyMaxBytes - fullBodyBytes - partialFooterReserve;
    if (partialImpAvail > 0) {
      const partialImp = budgetImportsSlice(result.imports, shownPath, partialImpAvail, raw);
      if (partialImp.imports !== undefined) {
        return {
          ...result,
          imports: partialImp.imports,
          truncated: true,
          truncatedBy: "budget",
          importsTruncated: true,
        };
      }
    }
    const omittedFooterReserve =
      1 +
      Buffer.byteLength(
        formatSingleTruncationFooter(shownPath, shownLines, result.totalSymbolLines, "budget", true, false),
        "utf8",
      );
    const bodyWithOmittedFooterBytes = baseNonBodyBytes + fullBodyBytes + omittedFooterReserve;
    if (
      bodyWithOmittedFooterBytes <= maxBytes ||
      (opts?.strictMaxBytes !== true &&
        maxBytes <= BODY_SHELL_SAFE_BYTES &&
        bodyWithOmittedFooterBytes <= BODY_SHELL_SAFE_BYTES)
    ) {
      const next: BodyResult = {
        ...result,
        truncated: true,
        truncatedBy: "budget",
        importsTruncated: true,
      };
      delete next.imports;
      return next;
    }
  }

  // Truncation is required: reserve the exact upper bound for the budget footer
  // (and upper-bound header width in case `startLine` gains digits on centering)
  // whenever `maxBytes` covers header + footer; on ultra-tiny budgets where
  // header + footer alone exceed `maxBytes`, avoid driving body allowance <= 0.
  const maxHeader = `${result.symbol} (${result.kind}, ${result.languageId}) in ${shownPath}:${fullEndLine}-${fullEndLine}${reexportSuffix}${macroGenSuffix}`;
  const maxHeaderBytes = Math.max(headerBytes, Buffer.byteLength(maxHeader, "utf8") + 1);
  const truncFooterReserveBytes = budgetTruncationFooterReserveBytes(
    shownPath,
    Math.max(result.totalSymbolLines, fullEndLine - result.startLine + 1),
  );
  const rawBodyAvailWithFooter =
    maxBytes - maxHeaderBytes - dedupedNoteBytes - existingPreambleBytes - truncFooterReserveBytes;
  const effectiveFooterReserve = rawBodyAvailWithFooter > 0 ? truncFooterReserveBytes : 0;
  const bodyMaxBytes =
    maxBytes - maxHeaderBytes - dedupedNoteBytes - existingPreambleBytes - effectiveFooterReserve;
  const cut = truncateTextLinesToBudget(
    result.body,
    result.startLine,
    result.symbolStartLine,
    result.symbolEndLine,
    bodyMaxBytes,
    maxBytes,
    raw,
  );

  // Line-centered budget slicing when `body <file>:<line>` is truncated and
  // top-down slicing would drop `effectiveAnchor` (above or below) or when already centered.
  const shouldCenter =
    cut.didTruncate &&
    effectiveAnchor !== undefined &&
    effectiveAnchor >= result.startLine &&
    effectiveAnchor <= fullEndLine &&
    (result.anchoredLine !== undefined || effectiveAnchor > cut.endLine || effectiveAnchor < cut.startLine);

  if (shouldCenter && effectiveAnchor !== undefined) {
    const preambleBytes = Buffer.byteLength(formatCenteredPreamble(effectiveAnchor, result.defLine), "utf8") + 1;
    const centeredMaxBytes = maxBytes - maxHeaderBytes - dedupedNoteBytes - preambleBytes - truncFooterReserveBytes;
    const centered = sliceLinesCenteredToMaxBytes(
      srcLines,
      result.startLine,
      effectiveAnchor,
      centeredMaxBytes,
      raw,
      opts?.anchorContext ?? 0,
    );
    const nextAnchoredLine =
      result.anchoredLine !== undefined || centered.startLine > result.startLine ? effectiveAnchor : undefined;
    const effectivePreambleBytes = nextAnchoredLine !== undefined ? preambleBytes : 0;
    const remainingAfterBody =
      maxBytes - maxHeaderBytes - dedupedNoteBytes - effectivePreambleBytes - truncFooterReserveBytes - centered.usedBytes;
    const impBudgeted =
      result.imports !== undefined
        ? budgetImportsSlice(result.imports, shownPath, Math.max(0, remainingAfterBody), raw)
        : { imports: undefined, didTruncate: false };

    let nextSymStart: number | undefined;
    let nextSymEnd: number | undefined;
    if (result.symbolStartLine !== undefined && result.symbolEndLine !== undefined) {
      if (centered.endLine >= result.symbolStartLine && centered.startLine <= result.symbolEndLine) {
        nextSymStart = Math.max(centered.startLine, result.symbolStartLine);
        nextSymEnd = Math.min(centered.endLine, result.symbolEndLine);
      }
    }
    const next: BodyResult = {
      ...result,
      startLine: centered.startLine,
      endLine: centered.endLine,
      body: centered.body,
      truncated: true,
      truncatedBy: "budget",
    };
    if (nextAnchoredLine !== undefined) {
      next.anchoredLine = nextAnchoredLine;
    } else {
      delete next.anchoredLine;
    }
    if (nextSymStart !== undefined && nextSymEnd !== undefined) {
      next.symbolStartLine = nextSymStart;
      next.symbolEndLine = nextSymEnd;
    } else {
      delete next.symbolStartLine;
      delete next.symbolEndLine;
    }
    delete next.importsTruncated;
    if (impBudgeted.imports !== undefined) {
      next.imports = impBudgeted.imports;
    } else {
      delete next.imports;
    }
    return next;
  }

  const remainingAfterBody =
    maxBytes - maxHeaderBytes - dedupedNoteBytes - existingPreambleBytes - effectiveFooterReserve - cut.usedBytes;
  const impBudgeted =
    result.imports !== undefined
      ? budgetImportsSlice(result.imports, shownPath, Math.max(0, remainingAfterBody), raw)
      : { imports: undefined, didTruncate: false };
  if (!cut.didTruncate && !impBudgeted.didTruncate) {
    return result;
  }

  const next: BodyResult = {
    ...result,
    startLine: cut.startLine,
    body: cut.body,
    endLine: cut.endLine,
    ...(cut.omitSymbolBounds
      ? {}
      : cut.symbolEndLine !== undefined
        ? { symbolEndLine: cut.symbolEndLine }
        : {}),
    truncated: true,
    truncatedBy: "budget",
  };
  if (cut.omitSymbolBounds) {
    delete next.symbolStartLine;
    delete next.symbolEndLine;
  }
  if (impBudgeted.didTruncate && !cut.didTruncate) {
    next.importsTruncated = true;
  } else {
    delete next.importsTruncated;
  }
  if (impBudgeted.imports !== undefined) {
    next.imports = impBudgeted.imports;
  } else {
    delete next.imports;
  }
  return next;
}

export interface BatchBodyBudgetItem {
  target: string;
  ok: boolean;
  result?: BodyResult;
  error?: { code: string; message: string; details?: unknown };
}

export interface BatchBodyBudgetOptions<T extends BatchBodyBudgetItem = BatchBodyBudgetItem> {
  /** Measure rendered character/byte cost of one batch item (defaults to raw body + imports chars). */
  measureItemChars?: (item: T) => number;
  /** Rendered cost of the `\n---\n` separator between items (default `0`). */
  separatorChars?: number;
  /** Reserved chars/bytes for the omitted-targets footer when trailing items are dropped (default `0`). */
  footerReserveChars?: number;
  /** True when `--raw` formatting omits `NN | ` line-number prefixes. */
  raw?: boolean;
  /** Optional display-path formatter for header accounting when capping the first symbol. */
  headerPathFor?: (file: string) => string;
  /** Optional 1-based requested `:line` lookup for line-centered first-item capping. */
  anchorLineFor?: (item: T) => number | undefined;
  /** Optional `--context` radius to prioritize when line-centering the first capped item. */
  anchorContext?: number;
}

function defaultMeasureBatchBodyItem(item: BatchBodyBudgetItem): number {
  if (!item.ok || item.result === undefined) {
    return Buffer.byteLength(item.target, "utf8") + Buffer.byteLength(item.error?.message ?? "", "utf8") + 16;
  }
  const res = item.result;
  const bodyBytes =
    res.variants !== undefined && res.variants.length > 1
      ? res.variants.reduce((sum, v) => sum + Buffer.byteLength(v.body, "utf8"), 0)
      : Buffer.byteLength(res.body, "utf8");
  const importsBytes = res.imports !== undefined ? Buffer.byteLength(res.imports.text, "utf8") : 0;
  return bodyBytes + importsBytes;
}

/** Maximum share of a mixed batch's byte budget reserved for failed/ambiguous
 *  items when capping an oversized first `ok` item (keeps `ok[0]` >= 72%). */
export const MIXED_BATCH_FAILED_MAX_FRACTION = 0.28;

/** Cap a multi-target `c80 body` batch within `budgetTokens` (~4 UTF-8
 *  bytes/token): preserves full order when everything fits; under overflow,
 *  enforces `maxChars` across both resolved and failed items, prioritizes
 *  resolved (`ok: true`) items ahead of leading misses so partial-success
 *  exit `0` is preserved, line-truncates the first resolved item if it alone
 *  exceeds the cap, and preserves original relative order among admitted items. */
export function applyBatchBodyBudget<T extends BatchBodyBudgetItem>(
  items: readonly T[],
  budgetTokens: number,
  opts?: BatchBodyBudgetOptions<T>,
): { items: T[]; truncated: boolean; omittedCount: number } {
  if (!Number.isInteger(budgetTokens) || budgetTokens <= 0 || items.length === 0) {
    return { items: [...items], truncated: false, omittedCount: 0 };
  }
  const maxChars = budgetTokens * 4;
  const measureItem = opts?.measureItemChars ?? defaultMeasureBatchBodyItem;
  const separatorChars = opts?.separatorChars ?? 0;
  const footerReserveChars = opts?.footerReserveChars ?? 0;
  const itemCosts = items.map((it) => measureItem(it));

  const totalAll =
    itemCosts.reduce((sum, cost) => sum + cost, 0) + Math.max(0, items.length - 1) * separatorChars;
  if (totalAll <= maxChars) {
    return { items: [...items], truncated: false, omittedCount: 0 };
  }

  const okIndices: number[] = [];
  const failedIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (items[i].ok && items[i].result !== undefined) {
      okIndices.push(i);
    } else {
      failedIndices.push(i);
    }
  }

  if (okIndices.length === 0) {
    const kept: T[] = [];
    let usedChars = 0;
    for (let i = 0; i < items.length; i++) {
      const sepCost = kept.length > 0 ? separatorChars : 0;
      const reserve = i < items.length - 1 ? footerReserveChars : 0;
      if (kept.length > 0 && usedChars + sepCost + itemCosts[i] + reserve > maxChars) {
        break;
      }
      kept.push(items[i]);
      usedChars += sepCost + itemCosts[i];
    }
    const omittedCount = items.length - kept.length;
    return { items: kept, truncated: omittedCount > 0, omittedCount };
  }

  const picked: number[] = [];
  const replacements = new Map<number, T>();
  let usedChars = 0;
  let emittedOkCount = 0;

  for (const idx of okIndices) {
    const sepCost = picked.length > 0 ? separatorChars : 0;
    const reserve = picked.length + 1 < items.length ? footerReserveChars : 0;
    if (usedChars + sepCost + itemCosts[idx] + reserve <= maxChars) {
      picked.push(idx);
      usedChars += sepCost + itemCosts[idx];
      emittedOkCount += 1;
      continue;
    }
    if (emittedOkCount === 0) {
      let failedReserve = 0;
      let totalFailedCost = 0;
      if (failedIndices.length > 0) {
        const maxFailedShare = Math.floor(maxChars * MIXED_BATCH_FAILED_MAX_FRACTION);
        let acc = 0;
        let stopped = false;
        for (const fIdx of failedIndices) {
          const fCost = separatorChars + itemCosts[fIdx];
          totalFailedCost += fCost;
          if (!stopped && acc + fCost <= maxFailedShare) {
            acc += fCost;
          } else {
            stopped = true;
          }
        }
        failedReserve = acc;
      }
      const willOmitAny = okIndices.length > 1 || failedReserve < totalFailedCost;
      const okFooterReserve = willOmitAny ? footerReserveChars : 0;
      const availBytes = Math.max(4, maxChars - usedChars - sepCost - failedReserve - okFooterReserve);
      const availTokens = Math.max(1, Math.floor(availBytes / 4));
      const res = items[idx].result!;
      const capped = applyBodyBudget(res, availTokens, {
        raw: opts?.raw,
        headerPath: opts?.headerPathFor?.(res.file),
        reexportPath: res.reexportedFrom ? opts?.headerPathFor?.(res.reexportedFrom.file) : undefined,
        anchorLine: opts?.anchorLineFor?.(items[idx]),
        anchorContext: opts?.anchorContext,
        strictMaxBytes: true,
      });
      const replacedItem = { ...items[idx], result: capped };
      replacements.set(idx, replacedItem);
      picked.push(idx);
      usedChars += sepCost + measureItem(replacedItem);
      emittedOkCount += 1;
      break;
    }
    break;
  }

  for (const idx of failedIndices) {
    const sepCost = picked.length > 0 ? separatorChars : 0;
    const reserve = picked.length + 1 < items.length ? footerReserveChars : 0;
    if (usedChars + sepCost + itemCosts[idx] + reserve > maxChars) {
      break;
    }
    picked.push(idx);
    usedChars += sepCost + itemCosts[idx];
  }

  picked.sort((a, b) => a - b);
  const omittedCount = items.length - picked.length;
  return {
    items: picked.map((idx) => replacements.get(idx) ?? items[idx]),
    truncated: true,
    omittedCount,
  };
}

/** Deduplicate `--with-imports` across a multi-target `c80 body` batch by
 *  canonical file path: the FIRST resolved (`ok: true`) target from each file
 *  keeps its full `imports` slice; subsequent resolved targets from the same
 *  file omit repeated `imports` and set `importsDeduped: true`. Unresolved /
 *  failed targets never mark a file as emitted. */
export function deduplicateBatchBodyImports<T extends BatchBodyBudgetItem>(items: readonly T[]): T[] {
  if (items.length < 2) {
    return [...items];
  }
  const emittedImportFiles = new Set<string>();
  return items.map((item) => {
    if (item === undefined || !item.ok || item.result === undefined) {
      return item;
    }
    const res = item.result;
    if (res.imports === undefined) {
      return item;
    }
    const canonFile = canonicalRoot(res.file);
    if (!emittedImportFiles.has(canonFile)) {
      emittedImportFiles.add(canonFile);
      return item;
    }
    const nextRes: BodyResult = { ...res, importsDeduped: true };
    delete nextRes.imports;
    return { ...item, result: nextRes };
  });
}

function appendFormattedCodeLines(
  out: string[],
  text: string,
  startLine: number,
  endLine: number,
  raw: boolean,
): void {
  if (raw) {
    out.push(text);
    return;
  }
  const width = String(endLine).length;
  const srcLines = text.split("\n");
  for (let i = 0; i < srcLines.length; i++) {
    const ln = String(startLine + i).padStart(width, " ");
    const line = srcLines[i];
    out.push(line.length === 0 ? `${ln} |` : `${ln} | ${line}`);
  }
}

function appendImportsSection(out: string[], shownPath: string, imports: ImportsSlice, raw: boolean): void {
  out.push(`--- imports (${shownPath}:${imports.startLine}-${imports.endLine}) ---`);
  appendFormattedCodeLines(out, imports.text, imports.startLine, imports.endLine, raw);
}

function displayBodyPath(absPath: string, workspaceRoot: string): string {
  const realFile = canonicalRoot(absPath);
  const realRoot = canonicalRoot(workspaceRoot);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  if (realFile === realRoot || realFile.startsWith(prefix)) {
    const rel = path.relative(realRoot, realFile);
    if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return realFile;
}

/** Format a single resolved `BodyResult` with 1-based line numbers (or verbatim
 *  disk lines when `opts.raw` is true) for zero-re-read editing. */
export function formatBodyText(
  result: BodyResult,
  workspaceRoot: string,
  opts?: { raw?: boolean },
): string {
  const raw = opts?.raw === true;
  const shownPath = displayBodyPath(result.file, workspaceRoot);
  const reexportSuffix =
    result.reexportedFrom !== undefined
      ? ` (re-exported from ${displayBodyPath(result.reexportedFrom.file, workspaceRoot)}:${result.reexportedFrom.line})`
      : "";
  const macroGenSuffix =
    result.macroGenerated !== undefined
      ? ` (generated via ${result.macroGenerated.macroName}! at L${result.macroGenerated.invocationStartLine}-L${result.macroGenerated.invocationEndLine})`
      : "";
  const hasMultiVariants =
    result.variants !== undefined &&
    (result.variants.length > 1 || (result.totalVariants !== undefined && result.totalVariants > 1));
  if (hasMultiVariants && result.variants !== undefined) {
    const totalVariantCount = result.totalVariants ?? result.variants.length;
    const out = [
      `${result.symbol} (${result.kind}, ${result.languageId}, ${totalVariantCount} #[cfg] variants) in ${shownPath}${reexportSuffix}`,
    ];
    if (result.imports !== undefined) {
      appendImportsSection(out, shownPath, result.imports, raw);
    } else if (result.importsDeduped === true) {
      out.push(`// imports for ${shownPath} shown above`);
    }
    let anyVariantTruncated = false;
    for (const variant of result.variants) {
      out.push(`--- ${variant.cfg} (${shownPath}:${variant.startLine}-${variant.endLine}) ---`);
      appendFormattedCodeLines(out, variant.body, variant.startLine, variant.endLine, raw);
      if (variant.truncated) {
        anyVariantTruncated = true;
        out.push(formatVariantTruncationFooter(shownPath, variant, result.truncatedBy));
      }
    }
    const omittedVariants =
      result.totalVariants !== undefined ? Math.max(0, result.totalVariants - result.variants.length) : 0;
    if (omittedVariants > 0) {
      out.push(
        `... (+${omittedVariants} more #[cfg] ${omittedVariants === 1 ? "variant" : "variants"} omitted by --budget)`,
      );
    } else if (
      result.truncated &&
      result.truncatedBy === "budget" &&
      !anyVariantTruncated &&
      result.importsTruncated === true
    ) {
      out.push(
        result.imports === undefined ? BODY_IMPORTS_OMITTED_FOOTER : BODY_IMPORTS_TRUNCATED_FOOTER,
      );
    }
    return out.join("\n");
  }

  const loc = `${shownPath}:${result.startLine}-${result.endLine}`;
  const out = [`${result.symbol} (${result.kind}, ${result.languageId}) in ${loc}${reexportSuffix}${macroGenSuffix}`];
  if (result.anchoredLine !== undefined) {
    out.push(formatCenteredPreamble(result.anchoredLine, result.defLine));
  }
  appendFormattedCodeLines(out, result.body, result.startLine, result.endLine, raw);
  if (result.truncated) {
    const shown =
      (result.symbolEndLine ?? result.endLine) - (result.symbolStartLine ?? result.startLine) + 1;
    out.push(
      formatSingleTruncationFooter(
        shownPath,
        shown,
        result.totalSymbolLines,
        result.truncatedBy,
        result.importsTruncated,
        result.imports !== undefined,
      ),
    );
  }
  if (result.imports !== undefined) {
    appendImportsSection(out, shownPath, result.imports, raw);
  } else if (result.importsDeduped === true) {
    out.push(`// imports for ${shownPath} shown above`);
  }
  return out.join("\n");
}

const REAL_DECLARATION_KINDS: ReadonlySet<OutlineSymbolKind> = new Set([
  "function",
  "method",
  "constructor",
  "class",
  "struct",
  "enum",
  "interface",
  "trait",
  "module",
  "impl",
  "type",
]);

interface ImportStatementMatch {
  result: BodyResult;
  fullStartLine: number;
  fullEndLine: number;
  stmtStartLine1: number;
  stmtEndLine1: number;
  startCol0?: number;
  endCol0?: number;
}

function isPositionInsideImportSpan(line1: number, col0: number, imp: ImportStatementMatch): boolean {
  if (line1 < imp.fullStartLine || line1 > imp.stmtEndLine1) {
    return false;
  }
  if (line1 === imp.stmtStartLine1 && imp.startCol0 !== undefined && col0 < imp.startCol0) {
    return false;
  }
  if (line1 === imp.stmtEndLine1 && imp.endCol0 !== undefined && col0 > imp.endCol0) {
    return false;
  }
  return true;
}

function resolveImportStatementAtLine(
  rawText: string,
  lines: readonly string[],
  canonFile: string,
  targetLine1: number,
  languageId: string,
  noDoc: boolean,
  maxLines: number,
  context: number,
  imports: ImportsSlice | undefined,
): ImportStatementMatch | undefined {
  const stmts = extractFileImportStatements(rawText, languageId);
  if (stmts.length === 0) {
    return undefined;
  }
  for (const stmt of stmts) {
    const fullWithDoc = computeSymbolBodySpan(lines, {
      symbol: "",
      defLine: stmt.headIdx + 1,
      rangeStartLine: stmt.startIdx + 1,
      rangeEndLine: stmt.endIdx + 1,
      isCallable: false,
      languageId,
      noDoc: false,
      maxLines: 0,
      context: 0,
    });
    // Rust crate/module inner docs (`//!`, `/*! ... */`) and inner attributes
    // (`#![...]`, single- or multi-line) belong to the file header, never to a
    // following `use` statement.
    let effectiveDocStart1 = fullWithDoc.startLine;
    if (languageId === "rust" && effectiveDocStart1 < stmt.startIdx + 1) {
      const normalized = lines.join("\n");
      const lineStarts = buildBodyLineStarts(lines);
      let afterInner0 = effectiveDocStart1 - 1;
      let i = effectiveDocStart1 - 1;
      while (i < stmt.startIdx) {
        const line = lines[i] ?? "";
        const ws = line.length - line.trimStart().length;
        const offset = lineStarts[i] + ws;
        if (line.startsWith("//!", ws)) {
          afterInner0 = i + 1;
          i += 1;
          continue;
        }
        if (normalized[offset] === "#") {
          const attrEnd = skipRustAttribute(normalized, offset, true);
          if (attrEnd > offset) {
            let cur = attrEnd;
            while (cur < normalized.length) {
              while (cur < normalized.length && (normalized[cur] === " " || normalized[cur] === "\t")) {
                cur += 1;
              }
              if (normalized[cur] === "#") {
                const nextEnd = skipRustAttribute(normalized, cur, true);
                if (nextEnd > cur) {
                  cur = nextEnd;
                  continue;
                }
              }
              break;
            }
            const endLine0 = bodyLineIndexAt(lineStarts, cur - 1);
            afterInner0 = Math.min(stmt.startIdx, endLine0 + 1);
            i = afterInner0;
            continue;
          }
        }
        if (normalized[offset] === "/" && normalized[offset + 1] === "*" && normalized[offset + 2] === "!") {
          const blockEnd = skipRustBlockComment(normalized, offset);
          const endLine0 = bodyLineIndexAt(lineStarts, Math.max(offset, blockEnd - 1));
          afterInner0 = Math.min(stmt.startIdx, endLine0 + 1);
          i = afterInner0;
          continue;
        }
        i += 1;
      }
      effectiveDocStart1 = Math.min(stmt.startIdx + 1, afterInner0 + 1);
    }
    if (targetLine1 < effectiveDocStart1 || targetLine1 > fullWithDoc.endLine) {
      continue;
    }
    const rawSym = lines
      .slice(stmt.headIdx, stmt.endIdx + 1)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const symbol = rawSym.length <= 120 ? rawSym : `${rawSym.slice(0, 117).trimEnd()}...`;
    const sliced = computeSymbolBodySpan(lines, {
      symbol,
      defLine: stmt.headIdx + 1,
      rangeStartLine: stmt.startIdx + 1,
      rangeEndLine: stmt.endIdx + 1,
      isCallable: false,
      languageId,
      noDoc,
      maxLines,
      context,
      ...(effectiveDocStart1 > fullWithDoc.startLine ? { minStartLine: effectiveDocStart1 } : {}),
    });
    return {
      fullStartLine: effectiveDocStart1,
      fullEndLine: fullWithDoc.endLine,
      stmtStartLine1: stmt.startIdx + 1,
      stmtEndLine1: stmt.endIdx + 1,
      ...(stmt.startCol0 !== undefined ? { startCol0: stmt.startCol0 } : {}),
      ...(stmt.endCol0 !== undefined ? { endCol0: stmt.endCol0 } : {}),
      result: {
        symbol,
        kind: "import",
        file: canonFile,
        languageId,
        startLine: sliced.startLine,
        endLine: sliced.endLine,
        ...(sliced.symbolStartLine !== undefined ? { symbolStartLine: sliced.symbolStartLine } : {}),
        ...(sliced.symbolEndLine !== undefined ? { symbolEndLine: sliced.symbolEndLine } : {}),
        defLine: sliced.defLine,
        totalSymbolLines: sliced.totalSymbolLines,
        truncated: sliced.truncated,
        body: sliced.body,
        ...(imports !== undefined ? { imports } : {}),
      },
    };
  }
  return undefined;
}

async function bodyWithExtractorInternal(
  extractor: BodyExtractor,
  params: BodyParams,
  kindScheme: KindScheme,
  hopDepth: number,
  visitedReexports: Set<string>,
  entryOrigin?: RustReexportOrigin,
): Promise<BodyOutcomeData> {
  const canonFile = canonicalRoot(params.file);
  let rawText: string;
  try {
    rawText = fs.readFileSync(canonFile, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      return { status: "not-found", message: `file not found: ${params.file}` };
    }
    const ioErr = new Error(`read failed (${code ?? "IO"}): ${params.file}`) as Error & { code?: string };
    ioErr.code = "io-error";
    throw ioErr;
  }

  const lines = splitNormalizedLines(rawText);
  const context =
    params.context !== undefined &&
    Number.isInteger(params.context) &&
    params.context >= MIN_CONTEXT_LINES &&
    params.context <= MAX_CONTEXT_LINES
      ? params.context
      : 0;
  const budget =
    params.budget !== undefined && Number.isInteger(params.budget) && params.budget >= 0
      ? params.budget
      : DEFAULT_BODY_BUDGET;
  const imports = params.withImports === true ? extractFileImports(rawText, params.languageId) : undefined;
  const anchorLine = params.target.kind === "line" ? params.target.line : undefined;
  const finishOk = (res: BodyResult, anchorOverride?: number): BodyOutcomeData => {
    const effectiveAnchor = anchorOverride ?? anchorLine;
    return {
      status: "ok",
      result:
        budget > 0
          ? applyBodyBudget(res, budget, {
              raw: params.raw,
              headerPath: relativeDisplayPath(res.file, params.workspaceRoot),
              reexportPath: res.reexportedFrom
                ? relativeDisplayPath(res.reexportedFrom.file, params.workspaceRoot)
                : undefined,
              ...(effectiveAnchor !== undefined ? { anchorLine: effectiveAnchor } : {}),
              anchorContext: context,
            })
          : res,
    };
  };

  const resolved = await resolveAnySymbolTarget(extractor, canonFile, params.target, kindScheme, params.languageId);

  // Top-of-file import statement extraction for `<file>:<line>`: fires when
  // no LSP symbol matched OR when the only LSP symbol(s) at that line lie
  // strictly inside the import statement's `(line, col)` span and are not real
  // declarations sharing the same line (e.g. `import ...; export function f()`).
  if (params.target.kind === "line") {
    const impMatch = resolveImportStatementAtLine(
      rawText,
      lines,
      canonFile,
      params.target.line,
      params.languageId,
      params.noDoc,
      params.maxLines,
      context,
      imports,
    );
    if (impMatch !== undefined) {
      const resolvedInsideImport =
        resolved.status === "not-found" ||
        (resolved.status === "ok" &&
          isPositionInsideImportSpan(resolved.target.cursor.line + 1, resolved.target.cursor.character, impMatch) &&
          !REAL_DECLARATION_KINDS.has(resolved.target.kind)) ||
        (resolved.status === "ambiguous" &&
          resolved.candidates.every((c) => isPositionInsideImportSpan(c.line, c.character, impMatch)) &&
          (resolved.resolvedTargets === undefined ||
            resolved.resolvedTargets.every((rt) => !REAL_DECLARATION_KINDS.has(rt.target.kind))));
      if (resolvedInsideImport) {
        return finishOk(impMatch.result);
      }
    }
  }

  // Rust `<file>:<line>` fallback onto item-level declarative macro invocations
  // (e.g. `disk_start_pos! { MetablockDiskStartPos, ... }` or `define_id!(ExternalId);`),
  // both at file top level (`resolved.status === "not-found"`) and inside an
  // enclosing inline `mod { ... }` where `documentSymbols` only sees the `mod`.
  if (params.languageId === "rust" && params.target.kind === "line") {
    const buildRustMacroInvocationBody = (
      inv: NonNullable<ReturnType<typeof findRustMacroInvocationAtLine>>,
    ): BodyResult => {
      const primaryName = extractRustMacroDeclaredPrimaryName(inv.rawArgs);
      const baseName = primaryName ?? `${inv.macroName}!`;
      const qualifiedSym = inv.containers.length > 0 ? `${inv.containers.join("::")}::${baseName}` : baseName;
      const sliced = computeSymbolBodySpan(lines, {
        symbol: qualifiedSym,
        defLine: inv.startLine0 + 1,
        rangeStartLine: inv.startLine0 + 1,
        rangeEndLine: inv.endLine0 + 1,
        isCallable: false,
        languageId: "rust",
        noDoc: params.noDoc,
        maxLines: params.maxLines,
        context,
        ...(anchorLine !== undefined ? { anchorLine } : {}),
      });
      return {
        symbol: qualifiedSym,
        kind: "macro",
        file: canonFile,
        languageId: "rust",
        startLine: sliced.startLine,
        endLine: sliced.endLine,
        ...(sliced.symbolStartLine !== undefined ? { symbolStartLine: sliced.symbolStartLine } : {}),
        ...(sliced.symbolEndLine !== undefined ? { symbolEndLine: sliced.symbolEndLine } : {}),
        defLine: sliced.defLine,
        totalSymbolLines: sliced.totalSymbolLines,
        truncated: sliced.truncated,
        ...(sliced.truncated ? { truncatedBy: "max-lines" as const } : {}),
        ...(sliced.anchoredLine !== undefined ? { anchoredLine: sliced.anchoredLine } : {}),
        body: sliced.body,
        ...(imports !== undefined ? { imports } : {}),
      };
    };

    if (
      resolved.status === "not-found" ||
      (resolved.status === "ok" &&
        resolved.target.kind === "module" &&
        params.target.line > resolved.target.defLine)
    ) {
      const inv = findRustMacroInvocationAtLine(lines, params.target.line);
      if (
        inv !== undefined &&
        (resolved.status === "not-found" ||
          (inv.startLine0 + 1 > resolved.target.defLine && inv.endLine0 + 1 <= resolved.target.rangeEndLine))
      ) {
        return finishOk(buildRustMacroInvocationBody(inv));
      }
    }
  }

  if (resolved.status === "not-found") {
    // Top-of-file header region extraction for `<file>:<line>` when no symbol,
    // import statement, or Rust macro invocation matched at that line.
    if (params.target.kind === "line") {
      const headerSlice = extractFileHeaderSlice(rawText, params.languageId, params.target.line, {
        maxLines: params.maxLines,
        context,
      });
      if (headerSlice !== undefined) {
        return finishOk({
          symbol: "<header>",
          kind: "header",
          file: canonFile,
          languageId: params.languageId,
          startLine: headerSlice.startLine,
          endLine: headerSlice.endLine,
          ...(headerSlice.symbolStartLine !== undefined ? { symbolStartLine: headerSlice.symbolStartLine } : {}),
          ...(headerSlice.symbolEndLine !== undefined ? { symbolEndLine: headerSlice.symbolEndLine } : {}),
          defLine: headerSlice.defLine,
          totalSymbolLines: headerSlice.totalHeaderLines,
          truncated: headerSlice.truncated,
          ...(headerSlice.truncated ? { truncatedBy: "max-lines" as const } : {}),
          ...(headerSlice.anchoredLine !== undefined ? { anchoredLine: headerSlice.anchoredLine } : {}),
          body: headerSlice.text,
        });
      }
    }

    if (params.languageId === "rust" && params.target.kind === "symbol") {
      const parsedSpec = splitQualifiedCallableSpec(params.target.symbolSpec.trim());

      // 1. Rust `pub use` barrel re-export resolution (shared multi-hop resolver).
      const coversDefLine = (res: BodyResult, file: string, line1: number): boolean =>
        res.file !== file ||
        res.defLine === line1 ||
        (line1 >= res.startLine && line1 <= res.endLine) ||
        (res.variants?.some((v) => v.defLine === line1 || (line1 >= v.startLine && line1 <= v.endLine)) ?? false);

      const reexportHop = await resolveRustPublicReexportHop<BodyResult>({
        barrelFile: canonFile,
        displayFile: params.file,
        rawText,
        symbolSpec: params.target.symbolSpec,
        hopDepth,
        visited: visitedReexports,
        entryOrigin,
        extractor,
        requeryByResolvedSymbol: true,
        resolveInFile: async (targetFile, target, nextHopDepth, visited, origin) => {
          const inner = await bodyWithExtractorInternal(
            extractor,
            { ...params, budget: 0, file: targetFile, target },
            kindScheme,
            nextHopDepth,
            visited,
            origin,
          );
          if (inner.status === "ok") {
            return {
              status: "ok",
              value: inner.result,
              symbol: inner.result.symbol,
              isImport: inner.result.kind === "import",
              coversDefLine: (defFile, defLine1) => coversDefLine(inner.result, defFile, defLine1),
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
        return finishOk({
          ...reexportHop.value,
          reexportedFrom: reexportHop.origin,
        });
      }

      // 2. Rust top-level macro-declared struct/item fallback.
      const macroMatches = findRustMacroDeclaredSymbols(lines, parsedSpec.name, parsedSpec.containers);
      if (macroMatches.length === 1) {
        const m = macroMatches[0];
        const qualifiedSym =
          m.containers.length > 0 ? `${m.containers.join("::")}::${m.symbolName}` : m.symbolName;
        const sliced = computeSymbolBodySpan(lines, {
          symbol: qualifiedSym,
          defLine: m.startLine0 + 1,
          rangeStartLine: m.startLine0 + 1,
          rangeEndLine: m.endLine0 + 1,
          isCallable: false,
          languageId: "rust",
          noDoc: params.noDoc,
          maxLines: params.maxLines,
          context,
        });
        return finishOk({
          symbol: qualifiedSym,
          kind: "macro",
          file: canonFile,
          languageId: "rust",
          startLine: sliced.startLine,
          endLine: sliced.endLine,
          ...(sliced.symbolStartLine !== undefined ? { symbolStartLine: sliced.symbolStartLine } : {}),
          ...(sliced.symbolEndLine !== undefined ? { symbolEndLine: sliced.symbolEndLine } : {}),
          defLine: sliced.defLine,
          totalSymbolLines: sliced.totalSymbolLines,
          truncated: sliced.truncated,
          ...(sliced.truncated ? { truncatedBy: "max-lines" as const } : {}),
          ...(sliced.anchoredLine !== undefined ? { anchoredLine: sliced.anchoredLine } : {}),
          body: sliced.body,
          ...(imports !== undefined ? { imports } : {}),
        });
      }
      if (macroMatches.length > 1) {
        return {
          status: "ambiguous",
          candidates: macroMatches.map((m) => ({
            file: canonFile,
            line: m.startLine0 + 1,
            character: 1,
            kind: "macro" as const,
          })),
          message: `multiple macro declarations match '${params.target.symbolSpec}' in ${params.file}`,
        };
      }

      // 3. Rust generated-method fallback (`Type::method` declared by a same-file
      //    `macro_rules!` definition, e.g. `MetablockDiskStartPos::since`).
      if (parsedSpec.containers.length >= 1) {
        const typeName = parsedSpec.containers[parsedSpec.containers.length - 1];
        const modContainers = parsedSpec.containers.slice(0, -1);
        const methodName = parsedSpec.name;
        const typeMacros = findRustMacroDeclaredSymbols(lines, typeName, modContainers);
        if (typeMacros.length === 1) {
          const m = typeMacros[0];
          const macroDefs = findRustMacroRulesDefinitions(lines, m.macroName);
          if (macroDefs.length > 0) {
            for (const macroDef of macroDefs) {
              const fnLine0 = findRustFnInMacroRulesBody(lines, macroDef, methodName);
              if (fnLine0 !== undefined) {
                const fnLine1 = fnLine0 + 1;
                const qualifiedSym = [...m.containers, typeName, methodName].join("::");
                const sliced = computeSymbolBodySpan(lines, {
                  symbol: qualifiedSym,
                  defLine: fnLine1,
                  rangeStartLine: macroDef.startLine0 + 1,
                  rangeEndLine: macroDef.endLine0 + 1,
                  isCallable: false,
                  languageId: "rust",
                  noDoc: params.noDoc,
                  maxLines: params.maxLines,
                  context,
                  anchorLine: fnLine1,
                });
                return finishOk(
                  {
                    symbol: qualifiedSym,
                    kind: "macro",
                    file: canonFile,
                    languageId: "rust",
                    startLine: sliced.startLine,
                    endLine: sliced.endLine,
                    ...(sliced.symbolStartLine !== undefined ? { symbolStartLine: sliced.symbolStartLine } : {}),
                    ...(sliced.symbolEndLine !== undefined ? { symbolEndLine: sliced.symbolEndLine } : {}),
                    defLine: sliced.defLine,
                    totalSymbolLines: sliced.totalSymbolLines,
                    truncated: sliced.truncated,
                    ...(sliced.truncated ? { truncatedBy: "max-lines" as const } : {}),
                    ...(sliced.anchoredLine !== undefined ? { anchoredLine: sliced.anchoredLine } : {}),
                    body: sliced.body,
                    ...(imports !== undefined ? { imports } : {}),
                    macroGenerated: {
                      macroName: m.macroName,
                      invocationStartLine: m.startLine0 + 1,
                      invocationEndLine: m.endLine0 + 1,
                    },
                  },
                  fnLine1,
                );
              }
            }
            // Same-file `macro_rules!` exists, but does NOT declare `fn <methodName>`.
            return resolved;
          }
          // `macro_rules! <m.macroName>` is imported from another module/crate.
          const relFile = relativeDisplayPath(canonFile, params.workspaceRoot) ?? params.file;
          return {
            status: "not-found",
            message: `no symbol named '${params.target.symbolSpec}' found in ${relFile} (note: '${typeName}' is declared by imported macro '${m.macroName}!' at L${m.startLine0 + 1}-L${m.endLine0 + 1}; run c80 shape ${typeName} or c80 body ${relFile}:${m.startLine0 + 1})`,
          };
        }
      }
    }
    return resolved;
  }

  if (resolved.status === "ambiguous") {
    if (params.languageId === "rust" && resolved.resolvedTargets !== undefined) {
      const merged = resolveRustCfgVariants(
        lines,
        canonFile,
        resolved.resolvedTargets,
        params.noDoc,
        params.maxLines,
        context,
        imports,
      );
      if (merged !== undefined) {
        return finishOk(merged);
      }
    }
    return { status: "ambiguous", candidates: resolved.candidates, message: resolved.message };
  }

  let target = resolved.target;
  // If rust-analyzer surfaced a macro-generated item whose LSP range sits
  // strictly inside the enclosing macro invocation (e.g. `pub struct CustomId`
  // inside `define_id!(...)`), widen to the full macro invocation span so the
  // invocation, closing delimiter, and attached doc/attributes stay intact.
  if (params.languageId === "rust" && params.target.kind === "symbol" && target.fromWrapperMacro !== true) {
    const parsedSpec = splitQualifiedCallableSpec(params.target.symbolSpec.trim());
    const macroMatches = findRustMacroDeclaredSymbols(lines, parsedSpec.name, parsedSpec.containers);
    const enclosingMacro = macroMatches.find(
      (m) =>
        target.defLine >= m.startLine0 + 1 &&
        target.defLine <= m.endLine0 + 1 &&
        (m.startLine0 + 1 < target.rangeStartLine || m.endLine0 + 1 > target.rangeEndLine) &&
        !isRustBraceWrapperMacroAtLine(lines, m.startLine0),
    );
    if (enclosingMacro !== undefined) {
      target = {
        ...target,
        defLine: enclosingMacro.startLine0 + 1,
        rangeStartLine: enclosingMacro.startLine0 + 1,
        rangeEndLine: enclosingMacro.endLine0 + 1,
        isCallable: false,
      };
    }
  }

  const sliced = computeSymbolBodySpan(lines, {
    symbol: target.symbol,
    defLine: target.defLine,
    rangeStartLine: target.rangeStartLine,
    rangeEndLine: target.rangeEndLine,
    isCallable: target.isCallable,
    languageId: params.languageId,
    noDoc: params.noDoc,
    maxLines: params.maxLines,
    context,
    ...(anchorLine !== undefined ? { anchorLine } : {}),
  });

  return finishOk({
    symbol: target.symbol,
    kind: target.kind,
    file: canonFile,
    languageId: params.languageId,
    startLine: sliced.startLine,
    endLine: sliced.endLine,
    ...(sliced.symbolStartLine !== undefined ? { symbolStartLine: sliced.symbolStartLine } : {}),
    ...(sliced.symbolEndLine !== undefined ? { symbolEndLine: sliced.symbolEndLine } : {}),
    defLine: sliced.defLine,
    totalSymbolLines: sliced.totalSymbolLines,
    truncated: sliced.truncated,
    ...(sliced.truncated ? { truncatedBy: "max-lines" as const } : {}),
    ...(sliced.anchoredLine !== undefined ? { anchoredLine: sliced.anchoredLine } : {}),
    body: sliced.body,
    ...(imports !== undefined ? { imports } : {}),
    ...(target.relatedImpls !== undefined && target.relatedImpls.length > 0
      ? { relatedImpls: target.relatedImpls }
      : {}),
  });
}

/** Execute `c80 body` against a ready extractor. Callers in `c80d` must
 *  perform `ensureOpen` (under `withWrite`) and `disk.sync` before entering
 *  `pool.withRead` and hold `withRead` across this entire call. */
export async function bodyWithExtractor(
  extractor: BodyExtractor,
  params: BodyParams,
  kindScheme: KindScheme = "lsp",
): Promise<BodyOutcomeData> {
  return await bodyWithExtractorInternal(extractor, params, kindScheme, 0, new Set<string>());
}
