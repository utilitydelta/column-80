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
import { fileURLToPath, pathToFileURL } from "url";
import { criticizeLangFor } from "../core/criticizeLang";
import { sliceFunction } from "../core/criticizeSlice";
import type { DefinitionLocation, SourceCursor } from "../core/extraction";
import { attachRunStart, declarationHeadLine } from "../core/symbols";
import type { KindScheme } from "../core/tightenRatify";
import {
  resolveAnySymbolTarget,
  splitQualifiedCallableSpec,
  type AmbiguousCandidate,
  type AmbiguousResolvedTarget,
  type CallableSpec,
  type DocumentSymbolCapable,
  type OutlineSymbolKind,
} from "./addressing";
import { extractFileImports, extractFileImportStatements, type ImportsSlice } from "./importsSlice";
import { canonicalRoot } from "./paths";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES, splitNormalizedLines } from "./verbatimWindows";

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

export interface BodyReexportOrigin {
  file: string;
  /** 1-based line in the re-exporting barrel file. */
  line: number;
}

export interface BodyResult {
  symbol: string;
  kind: OutlineSymbolKind;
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
  let line = triviaStart0;
  let inBlock = false;
  while (line < head0) {
    const trimmed = (lines[line] ?? "").trim();
    if (inBlock) {
      if (trimmed.includes("*/")) {
        inBlock = false;
      }
      line++;
      continue;
    }
    if (trimmed === "") {
      line++;
      continue;
    }
    if (!isPython && trimmed.startsWith("//")) {
      line++;
      continue;
    }
    if (!isPython && trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) {
        inBlock = true;
      }
      line++;
      continue;
    }
    if (isPython && trimmed.startsWith("#")) {
      line++;
      continue;
    }
    break;
  }
  return Math.min(line, head0);
}

function hasBlankLineBetween(lines: readonly string[], from0: number, to0: number): boolean {
  for (let i = from0; i < to0; i++) {
    if ((lines[i] ?? "").trim() === "") {
      return true;
    }
  }
  return false;
}

function isTsLikeBodyLanguage(languageId: string): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

/** Audit whether `[start0, head0 - 1]` consists strictly of contiguous leading
 *  trivia (comments, doc comments, attributes/decorators, or multi-line
 *  attribute/block-comment continuations) with ZERO sibling declaration/code
 *  tokens on any line. Returns `head0` if valid, or the 0-based index of the
 *  offending non-trivia line. */
function auditPureLeadingTrivia(
  lines: readonly string[],
  start0: number,
  head0: number,
  languageId: string,
): number {
  const isRust = languageId === "rust";
  const isCSharp = languageId === "csharp";
  const isPython = languageId === "python";
  const isDecoratorLang = isPython || isTsLikeBodyLanguage(languageId);

  let blockCommentDepth = 0;
  let attrKind: "bracket" | "decorator" | null = null;
  let attrDepth = 0;
  let literal: string | undefined;
  let rawHashes = -1;
  let csVerbatimString = false;
  let csRawQuotes = 0;

  for (let idx = start0; idx < head0; idx++) {
    const line = lines[idx] ?? "";
    if (blockCommentDepth === 0 && attrKind === null && line.trim() === "") {
      return idx;
    }

    let afterDecoratorChain = false;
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
            i += 2;
            continue;
          }
          if (ch === literal) {
            literal = undefined;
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
        if (ch === "`" && isTsLikeBodyLanguage(languageId)) {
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
          } else if (ch === ")" || ch === "]" || ch === "}") {
            attrDepth -= 1;
            if (attrDepth <= 0) {
              attrKind = null;
              attrDepth = 0;
              afterDecoratorChain = true;
            }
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
          afterDecoratorChain = false;
          i += 1;
          continue;
        }
        if (isTsLikeBodyLanguage(languageId) && ch === "<") {
          let angle = 1;
          let k = i + 1;
          let innerQuote: string | undefined;
          while (k < line.length && angle > 0) {
            const c = line[k];
            if (innerQuote !== undefined) {
              if (c === "\\") {
                k += 2;
                continue;
              }
              if (c === innerQuote) {
                innerQuote = undefined;
              }
              k += 1;
              continue;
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
          if (angle === 0) {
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

    // Regular Rust strings, JS/TS template backticks, and Python triple-quoted
    // strings legally span newlines; reset only single-line string literals.
    if (
      literal !== undefined &&
      literal !== "`" &&
      literal.length !== 3 &&
      !(isRust && literal === '"')
    ) {
      literal = undefined;
    }
  }

  return blockCommentDepth === 0 &&
    attrKind === null &&
    rawHashes < 0 &&
    !csVerbatimString &&
    csRawQuotes === 0 &&
    literal === undefined
    ? head0
    : start0;
}

/** Return the earliest 0-based line in `[candidateStart0, head0]` whose entire
 *  suffix up to `head0 - 1` is pure leading trivia (never sibling code). */
function findStrictLeadingTriviaStart(
  lines: readonly string[],
  candidateStart0: number,
  head0: number,
  languageId: string,
): number {
  let start = Math.max(0, Math.min(candidateStart0, head0));
  while (start < head0) {
    const badLine = auditPureLeadingTrivia(lines, start, head0, languageId);
    if (badLine === head0) {
      return start;
    }
    start = badLine + 1;
  }
  return head0;
}

export interface SymbolBodySlice {
  startLine: number;
  endLine: number;
  symbolStartLine?: number;
  symbolEndLine?: number;
  defLine: number;
  totalSymbolLines: number;
  truncated: boolean;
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
  let withDocStart0 = findStrictLeadingTriviaStart(
    lines,
    attachRunStart(getLine, head0, lineComments),
    head0,
    opts.languageId,
  );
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
        const strictSlicedStart0 = findStrictLeadingTriviaStart(lines, slicedStart0, head0, opts.languageId);
        if (
          opts.languageId !== "python" &&
          strictSlicedStart0 < withDocStart0 &&
          !hasBlankLineBetween(lines, strictSlicedStart0, withDocStart0)
        ) {
          withDocStart0 = strictSlicedStart0;
        }
        if (slicedEnd0 > fullEnd0) {
          fullEnd0 = slicedEnd0;
        }
      }
    }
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

/** Advance past a Rust outer (`#[...]`) or inner (`#![...]`) attribute starting
 *  at `#`, returning the index immediately after the matching `]` or -1. */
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
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
    }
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
  kind: "impl" | "module";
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

/** Brace-balanced scanner returning all enclosing `impl ... { ... }` and
 *  `mod ... { ... }` blocks (with their headers and `#[cfg(...)]` attributes)
 *  active at `(targetLine0, targetCol0?)`. */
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
  let awaitingBlock: { kind: "impl" | "module"; depth: number; cfgs: string[]; headerStart: number } | undefined;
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

function resolveRustCfgVariants(
  lines: readonly string[],
  canonFile: string,
  resolvedTargets: readonly AmbiguousResolvedTarget[],
  noDoc: boolean,
  maxLines: number,
  context: number,
  imports: ImportsSlice | undefined,
): BodyResult | undefined {
  if (resolvedTargets.length < 2) {
    return undefined;
  }
  const sharedSymbol = resolvedTargets[0].target.symbol;
  const sharedKind = resolvedTargets[0].target.kind;
  if (
    !resolvedTargets.every(
      (entry) => entry.target.symbol === sharedSymbol && entry.target.kind === sharedKind,
    )
  ) {
    return undefined;
  }

  let sharedLspIdentity: string | undefined;
  let sharedSourceIdentity: string | undefined;
  const built: Array<{ kind: OutlineSymbolKind; variant: BodyVariant }> = [];
  for (const entry of resolvedTargets) {
    const target = entry.target;
    const lspBlocks = entry.enclosingRustBlocks ?? [];
    const sourceBlocks = findEnclosingRustBlocks(lines, target.defLine - 1, target.cursor.character);

    // Every candidate must belong to the exact same canonical enclosing Rust
    // container/trait chain so distinct trait impls (`Display` vs `Debug`,
    // `From<u32>` vs `From<String>`, inherent vs trait) refuse as ambiguous.
    const lspIdentity = lspBlocks
      .map((blk) => normalizeRustContainerHeader(blk.kind, blk.rawName ?? ""))
      .join("\u0000");
    const sourceIdentity = sourceBlocks
      .map((blk) => normalizeRustContainerHeader(blk.kind, blk.header))
      .join("\u0000");
    if (sharedLspIdentity === undefined) {
      sharedLspIdentity = lspIdentity;
      sharedSourceIdentity = sourceIdentity;
    } else if (lspIdentity !== sharedLspIdentity || sourceIdentity !== sharedSourceIdentity) {
      return undefined;
    }

    const sourceCfgs = sourceBlocks.flatMap((b) => b.cfgs);
    let enclosingCfgs: string[];
    if (sourceBlocks.length >= lspBlocks.length && sourceBlocks.length > 0) {
      // Source-scanned blocks preserve exact column boundaries for same-line
      // nested containers (`mod m { #[cfg(...)] impl Foo { ... } }`), where
      // line-based attribute lookback on `lspBlocks` would re-read outer cfgs.
      enclosingCfgs = sourceCfgs;
    } else if (lspBlocks.length > 0) {
      enclosingCfgs = [];
      for (const blk of lspBlocks) {
        enclosingCfgs.push(...extractRustLeadingCfgAttributes(lines, blk.defLine0, blk.effStartLine0));
      }
      if (enclosingCfgs.length === 0) {
        enclosingCfgs = sourceCfgs;
      }
    } else {
      enclosingCfgs = sourceCfgs;
    }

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
    const cfgs = [...enclosingCfgs, ...ownCfgs];
    if (cfgs.length === 0) {
      return undefined;
    }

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
    truncated: variants.some((v) => v.truncated),
    body: first.body,
    ...(imports !== undefined ? { imports } : {}),
    variants,
  };
}

// ---------------------------------------------------------------------------
// Rust `pub use` re-export parsing & macro-declared symbol fallback
// ---------------------------------------------------------------------------

export interface RustPublicReexportEntry {
  /** Publicly exported symbol name (alias if `as Alias`, else leaf ident). */
  exportedName: string;
  /** Original symbol name in the target module (before any `as Alias`). */
  origName: string;
  /** Full path segments including `origName`, e.g. `["crate", "inner", "Engine"]`. */
  pathSegments: string[];
  /** 0-based line where `pub ... use` starts. */
  stmtStartLine0: number;
  /** 0-based line of the `origName` identifier token inside the `pub use` statement. */
  tokenLine0: number;
  /** 0-based UTF-16 column of the `origName` identifier token. */
  tokenChar0: number;
}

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

function scanRustBodyUseSemi(text: string, start: number): number {
  let braceDepth = 0;
  let i = start;
  while (i < text.length) {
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
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth === 0) {
        return -1;
      }
      braceDepth -= 1;
    } else if (ch === ";" && braceDepth === 0) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function parseRustUseTreeEntries(
  text: string,
  startPos: number,
  endPos: number,
  prefix: readonly string[],
  stmtStartLine0: number,
  lineStarts: readonly number[],
  out: RustPublicReexportEntry[],
): number {
  let pos = skipRustBodyTrivia(text, startPos);
  if (pos >= endPos) {
    return pos;
  }
  if (text[pos] === ":" && text[pos + 1] === ":") {
    pos = skipRustBodyTrivia(text, pos + 2);
  }
  if (text[pos] === "*") {
    return pos + 1;
  }
  if (text[pos] === "{") {
    pos += 1;
    while (pos < endPos) {
      pos = skipRustBodyTrivia(text, pos);
      if (pos >= endPos || text[pos] === "}") {
        return pos < endPos ? pos + 1 : endPos;
      }
      pos = parseRustUseTreeEntries(text, pos, endPos, prefix, stmtStartLine0, lineStarts, out);
      pos = skipRustBodyTrivia(text, pos);
      if (text[pos] === ",") {
        pos += 1;
      } else if (text[pos] === "}") {
        return pos + 1;
      } else {
        break;
      }
    }
    return pos;
  }

  const segs: Array<{ ident: string; start: number }> = [];
  while (pos < endPos) {
    pos = skipRustBodyTrivia(text, pos);
    const id = readRustBodyIdent(text, pos);
    if (id === undefined) {
      break;
    }
    segs.push({ ident: id.ident, start: id.start });
    pos = skipRustBodyTrivia(text, id.end);
    if (text[pos] === ":" && text[pos + 1] === ":") {
      pos = skipRustBodyTrivia(text, pos + 2);
      if (text[pos] === "{" || text[pos] === "*") {
        const nextPrefix = [...prefix, ...segs.map((s) => s.ident)];
        return parseRustUseTreeEntries(text, pos, endPos, nextPrefix, stmtStartLine0, lineStarts, out);
      }
      continue;
    }
    break;
  }

  if (segs.length === 0) {
    return pos;
  }

  const lastSeg = segs[segs.length - 1];
  let origName = lastSeg.ident;
  let tokenOffset = lastSeg.start;
  let fullPath = [...prefix, ...segs.map((s) => s.ident)];
  if (origName === "self") {
    if (fullPath.length < 2) {
      return pos;
    }
    fullPath = fullPath.slice(0, -1);
    origName = fullPath[fullPath.length - 1];
    tokenOffset = segs.length >= 2 ? segs[segs.length - 2].start : lastSeg.start;
  }

  let exportedName = origName;
  const maybeAs = readRustBodyIdent(text, pos);
  if (maybeAs !== undefined && maybeAs.ident === "as") {
    const afterAs = skipRustBodyTrivia(text, maybeAs.end);
    const alias = readRustBodyIdent(text, afterAs);
    if (alias !== undefined) {
      pos = alias.end;
      if (alias.ident === "_") {
        return pos;
      }
      exportedName = alias.ident;
    }
  }

  const tokenLine0 = bodyLineIndexAt(lineStarts, tokenOffset);
  const tokenChar0 = tokenOffset - lineStarts[tokenLine0];
  out.push({
    exportedName,
    origName,
    pathSegments: fullPath,
    stmtStartLine0,
    tokenLine0,
    tokenChar0,
  });
  return pos;
}

/** Parse top-level Rust public re-exports (`pub use`, `pub(crate) use`,
 *  `pub(super) use`, `pub(in ...) use`, including grouped/nested trees and
 *  `as Alias`), strictly ignoring private `use` statements. */
export function parseRustPublicReexports(rawText: string): RustPublicReexportEntry[] {
  const lines = splitNormalizedLines(rawText);
  if (lines.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  const lineStarts = buildBodyLineStarts(lines);
  const out: RustPublicReexportEntry[] = [];
  let braceDepth = 0;
  let atItemStart = true;
  let i = 0;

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
        if (braceDepth === 0) atItemStart = false;
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      if (braceDepth === 0) atItemStart = false;
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        if (braceDepth === 0) atItemStart = false;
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
      braceDepth += 1;
      atItemStart = false;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0) atItemStart = true;
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (braceDepth === 0) atItemStart = true;
      i += 1;
      continue;
    }
    const id = readRustBodyIdent(text, i);
    if (id !== undefined) {
      if (braceDepth === 0 && atItemStart && id.ident === "pub") {
        let cur = skipRustBodyTrivia(text, id.end);
        if (text[cur] === "(") {
          const visEnd = skipRustDelimited(text, cur, "(", ")");
          cur = skipRustBodyTrivia(text, visEnd);
        }
        const nextTok = readRustBodyIdent(text, cur);
        if (nextTok !== undefined && nextTok.ident === "use") {
          const semi = scanRustBodyUseSemi(text, nextTok.end);
          if (semi >= 0) {
            const stmtStartLine0 = bodyLineIndexAt(lineStarts, i);
            parseRustUseTreeEntries(text, nextTok.end, semi, [], stmtStartLine0, lineStarts, out);
            i = semi + 1;
            atItemStart = true;
            continue;
          }
        }
      }
      if (braceDepth === 0) atItemStart = false;
      i = id.end;
      continue;
    }
    if (braceDepth === 0) atItemStart = false;
    i += 1;
  }

  return out;
}

function findNearestRustCrateRoot(filePath: string): string | undefined {
  let dir = path.dirname(canonicalRoot(filePath));
  for (;;) {
    if (fs.existsSync(path.join(dir, "Cargo.toml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function isFileInsideDir(candidateFile: string, dir: string): boolean {
  const rel = path.relative(dir, candidateFile);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Resolve same-crate sibling `.rs` candidate files for a Rust `pub use` path
 *  as a fallback when `definition()` is absent or points back to the barrel. */
function resolveRustSiblingModuleFiles(
  barrelFile: string,
  pathSegments: readonly string[],
  opts?: { treatLeafAsModule?: boolean },
): string[] {
  const treatLeafAsModule = opts?.treatLeafAsModule === true;
  if (pathSegments.length < (treatLeafAsModule ? 1 : 2)) {
    return [];
  }
  const crateRoot = findNearestRustCrateRoot(barrelFile);
  if (crateRoot === undefined) {
    return [];
  }
  const srcRoot = path.join(crateRoot, "src");
  const baseName = path.basename(barrelFile);
  const barrelDir = path.dirname(barrelFile);
  const moduleDir =
    baseName === "mod.rs" || baseName === "lib.rs" || baseName === "main.rs"
      ? barrelDir
      : path.join(barrelDir, path.basename(barrelFile, ".rs"));

  const modSegs = treatLeafAsModule ? [...pathSegments] : pathSegments.slice(0, -1);
  const rootsAndRels: Array<{ base: string; segs: string[] }> = [];
  if (modSegs[0] === "crate") {
    rootsAndRels.push({ base: srcRoot, segs: modSegs.slice(1) });
  } else if (modSegs[0] === "self") {
    rootsAndRels.push({ base: moduleDir, segs: modSegs.slice(1) });
  } else if (modSegs[0] === "super") {
    // Start at `moduleDir` (not `barrelDir`) so `super::` in a non-`mod.rs`
    // submodule such as `src/shard/barrel.rs` climbs once to `src/shard/`.
    let cur = moduleDir;
    let idx = 0;
    while (idx < modSegs.length && modSegs[idx] === "super") {
      const parent = path.dirname(cur);
      if (parent === cur) {
        break;
      }
      cur = parent;
      idx += 1;
    }
    rootsAndRels.push({ base: cur, segs: modSegs.slice(idx) });
  } else {
    rootsAndRels.push({ base: moduleDir, segs: [...modSegs] });
    if (moduleDir !== srcRoot) {
      rootsAndRels.push({ base: srcRoot, segs: [...modSegs] });
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const tryPush = (candidate: string): void => {
    try {
      if (!fs.statSync(candidate).isFile()) {
        return;
      }
      const canon = canonicalRoot(candidate);
      if (canon === barrelFile || !isFileInsideDir(canon, crateRoot) || seen.has(canon)) {
        return;
      }
      seen.add(canon);
      out.push(canon);
    } catch {
      // missing candidate
    }
  };

  for (const { base, segs } of rootsAndRels) {
    if (segs.length === 0) {
      // Include `${base}.rs` for Rust 2018+ parent modules (`src/shard.rs`).
      tryPush(`${base}.rs`);
      tryPush(path.join(base, "lib.rs"));
      tryPush(path.join(base, "main.rs"));
      tryPush(path.join(base, "mod.rs"));
      continue;
    }
    if (segs.some((s) => s.length === 0 || s === "." || s === ".." || s.includes("/") || s.includes("\\"))) {
      continue;
    }
    const target = path.join(base, ...segs);
    tryPush(`${target}.rs`);
    tryPush(path.join(target, "mod.rs"));
    if (!treatLeafAsModule && segs.length >= 2) {
      const parentTarget = path.join(base, ...segs.slice(0, -1));
      tryPush(`${parentTarget}.rs`);
      tryPush(path.join(parentTarget, "mod.rs"));
    }
  }
  return out;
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

  if (result.variants !== undefined && result.variants.length > 1) {
    const origVariantCount = result.totalVariants ?? result.variants.length;
    const header = `${result.symbol} (${result.kind}, ${result.languageId}, ${origVariantCount} #[cfg] variants) in ${shownPath}${reexportSuffix}`;
    const headerBytes = Buffer.byteLength(header, "utf8") + 1;
    const keptVariants: BodyVariant[] = [];
    let remaining = maxBytes - headerBytes;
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
      if (vFullBytes <= bodyAvail) {
        keptVariants.push(v);
        remaining -= subHeaderBytes + vFullBytes;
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

  const header = `${result.symbol} (${result.kind}, ${result.languageId}) in ${shownPath}:${result.startLine}-${result.endLine}${reexportSuffix}`;
  const headerBytes = Buffer.byteLength(header, "utf8") + 1;
  const dedupedNoteBytes =
    result.imports === undefined && result.importsDeduped === true
      ? 1 + Buffer.byteLength(`// imports for ${shownPath} shown above`, "utf8")
      : 0;
  const cut = truncateTextLinesToBudget(
    result.body,
    result.startLine,
    result.symbolStartLine,
    result.symbolEndLine,
    maxBytes - headerBytes - dedupedNoteBytes,
    maxBytes,
    raw,
  );
  const remainingAfterBody = maxBytes - headerBytes - dedupedNoteBytes - cut.usedBytes;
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
      const availBytes = Math.max(4, maxChars - usedChars - sepCost - reserve);
      const availTokens = Math.max(1, Math.floor(availBytes / 4));
      const res = items[idx].result!;
      const capped = applyBodyBudget(res, availTokens, {
        raw: opts?.raw,
        headerPath: opts?.headerPathFor?.(res.file),
        reexportPath: res.reexportedFrom ? opts?.headerPathFor?.(res.reexportedFrom.file) : undefined,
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
    if (!item.ok || item.result === undefined) {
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
        const shown =
          (variant.symbolEndLine ?? variant.endLine) - (variant.symbolStartLine ?? variant.startLine) + 1;
        const byBudget = (variant.truncatedBy ?? result.truncatedBy) === "budget";
        if (byBudget) {
          out.push(
            shown < variant.totalSymbolLines
              ? `... (truncated by --budget: showing ${shown} of ${variant.totalSymbolLines} lines; re-run with --budget 0 for full body or c80 outline ${shownPath} --match <re>)`
              : `... (truncated by --budget; re-run with --budget 0 for full body) [or c80 outline ${shownPath} --match <re>]`,
          );
        } else {
          out.push(
            `... (truncated: showing ${shown} of ${variant.totalSymbolLines} lines; re-run with --max-lines 0 for full body)`,
          );
        }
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
        result.imports === undefined
          ? "... (imports omitted by --budget; re-run with --budget 0 for full output)"
          : "... (imports truncated by --budget; re-run with --budget 0 for full output)",
      );
    }
    return out.join("\n");
  }

  const loc = `${shownPath}:${result.startLine}-${result.endLine}`;
  const out = [`${result.symbol} (${result.kind}, ${result.languageId}) in ${loc}${reexportSuffix}`];
  appendFormattedCodeLines(out, result.body, result.startLine, result.endLine, raw);
  if (result.truncated) {
    const shown =
      (result.symbolEndLine ?? result.endLine) - (result.symbolStartLine ?? result.startLine) + 1;
    if (result.truncatedBy === "budget") {
      if (shown < result.totalSymbolLines) {
        out.push(
          `... (truncated by --budget: showing ${shown} of ${result.totalSymbolLines} lines; re-run with --budget 0 for full body or c80 outline ${shownPath} --match <re>)`,
        );
      } else if (result.importsTruncated === true) {
        out.push(
          result.imports === undefined
            ? "... (imports omitted by --budget; re-run with --budget 0 for full output)"
            : "... (imports truncated by --budget; re-run with --budget 0 for full output)",
        );
      } else {
        out.push(
          `... (truncated by --budget; re-run with --budget 0 for full body) [or c80 outline ${shownPath} --match <re>]`,
        );
      }
    } else {
      out.push(
        `... (truncated: showing ${shown} of ${result.totalSymbolLines} lines; re-run with --max-lines 0 for full body)`,
      );
    }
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
    if (targetLine1 < fullWithDoc.startLine || targetLine1 > fullWithDoc.endLine) {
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
    });
    return {
      fullStartLine: fullWithDoc.startLine,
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

const MAX_REEXPORT_HOPS = 4;

async function bodyWithExtractorInternal(
  extractor: BodyExtractor,
  params: BodyParams,
  kindScheme: KindScheme,
  hopDepth: number,
  visitedReexports: Set<string>,
): Promise<BodyOutcomeData> {
  const canonFile = canonicalRoot(params.file);
  let rawText: string;
  try {
    rawText = fs.readFileSync(canonFile, "utf8");
  } catch {
    return { status: "not-found", message: `file not found: ${params.file}` };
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
  const finishOk = (res: BodyResult): BodyOutcomeData => ({
    status: "ok",
    result:
      budget > 0
        ? applyBodyBudget(res, budget, {
            raw: params.raw,
            headerPath: relativeDisplayPath(res.file, params.workspaceRoot),
            reexportPath: res.reexportedFrom
              ? relativeDisplayPath(res.reexportedFrom.file, params.workspaceRoot)
              : undefined,
          })
        : res,
  });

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

  if (resolved.status === "not-found") {
    if (params.languageId === "rust" && params.target.kind === "symbol") {
      const parsedSpec = splitQualifiedCallableSpec(params.target.symbolSpec.trim());

      // 1. Rust `pub use` re-export resolution (with bounded hop limit & cycle guard).
      if (hopDepth < MAX_REEXPORT_HOPS) {
        const reexportKey = parsedSpec.containers.length > 0 ? parsedSpec.containers[0] : parsedSpec.name;
        const reexports = parseRustPublicReexports(rawText).filter((e) => e.exportedName === reexportKey);
        if (reexports.length > 1) {
          return {
            status: "ambiguous",
            candidates: reexports.map((r) => ({
              file: canonFile,
              line: r.tokenLine0 + 1,
              character: r.tokenChar0 + 1,
            })),
            message: `multiple public re-exports match '${params.target.symbolSpec}' in ${params.file}`,
          };
        }
        if (reexports.length === 1) {
          const entry = reexports[0];
          const visitKey = `${canonFile}\u0000${entry.exportedName}\u0000${params.target.symbolSpec}`;
          if (!visitedReexports.has(visitKey)) {
            visitedReexports.add(visitKey);
            const barrelOrigin: BodyReexportOrigin = { file: canonFile, line: entry.tokenLine0 + 1 };
            const targetSymbolSpec =
              parsedSpec.containers.length > 0
                ? [entry.origName, ...parsedSpec.containers.slice(1), parsedSpec.name].join("::")
                : entry.origName;
            const memberSpec =
              parsedSpec.containers.length > 0
                ? [...parsedSpec.containers.slice(1), parsedSpec.name].join("::")
                : undefined;
            const coversDefLine = (res: BodyResult, file: string, line1: number): boolean =>
              res.file !== file ||
              res.defLine === line1 ||
              (line1 >= res.startLine && line1 <= res.endLine) ||
              (res.variants?.some((v) => v.defLine === line1 || (line1 >= v.startLine && line1 <= v.endLine)) ??
                false);

            // Step A: LSP `definition()` at the re-exported identifier token.
            // Try `bySym` FIRST so multi-arm `#[cfg]` definitions preserve all
            // sibling arms, falling back to `byLine` (and re-querying by the
            // resolved symbol name to recover chained aliased `#[cfg]` arms) or
            // re-exported module member lookup when `bySym` fails.
            if (typeof extractor.definition === "function") {
              try {
                const def = await extractor.definition({
                  uri: pathToFileURL(canonFile).href,
                  line: entry.tokenLine0,
                  character: entry.tokenChar0,
                });
                if (def !== undefined && def.uri.startsWith("file:")) {
                  let defFile: string | undefined;
                  try {
                    defFile = canonicalRoot(fileURLToPath(def.uri));
                  } catch {
                    defFile = undefined;
                  }
                  if (
                    defFile !== undefined &&
                    !(defFile === canonFile && def.range.startLine === entry.tokenLine0)
                  ) {
                    const defLine1 = def.range.startLine + 1;
                    const bySym = await bodyWithExtractorInternal(
                      extractor,
                      { ...params, budget: 0, file: defFile, target: { kind: "symbol", symbolSpec: targetSymbolSpec } },
                      kindScheme,
                      hopDepth + 1,
                      visitedReexports,
                    );
                    if (bySym.status === "ok") {
                      const matchesDefLine =
                        parsedSpec.containers.length > 0 || coversDefLine(bySym.result, defFile, defLine1);
                      if (matchesDefLine) {
                        return finishOk({
                          ...bySym.result,
                          reexportedFrom: bySym.result.reexportedFrom ?? barrelOrigin,
                        });
                      }
                    }
                    if (parsedSpec.containers.length === 0) {
                      const byLine = await bodyWithExtractorInternal(
                        extractor,
                        { ...params, budget: 0, file: defFile, target: { kind: "line", line: defLine1 } },
                        kindScheme,
                        hopDepth + 1,
                        visitedReexports,
                      );
                      if (byLine.status === "ok" && byLine.result.kind !== "import") {
                        if (byLine.result.symbol !== targetSymbolSpec) {
                          const byResolvedSym = await bodyWithExtractorInternal(
                            extractor,
                            {
                              ...params,
                              budget: 0,
                              file: defFile,
                              target: { kind: "symbol", symbolSpec: byLine.result.symbol },
                            },
                            kindScheme,
                            hopDepth + 1,
                            visitedReexports,
                          );
                          if (
                            byResolvedSym.status === "ok" &&
                            coversDefLine(byResolvedSym.result, defFile, defLine1)
                          ) {
                            return finishOk({
                              ...byResolvedSym.result,
                              reexportedFrom: byResolvedSym.result.reexportedFrom ?? barrelOrigin,
                            });
                          }
                        }
                        return finishOk({
                          ...byLine.result,
                          reexportedFrom: byLine.result.reexportedFrom ?? barrelOrigin,
                        });
                      }
                    } else if (memberSpec !== undefined) {
                      const defIsReexportedModule =
                        (def.range.startLine === 0 && def.range.startCharacter === 0) ||
                        path.basename(defFile, ".rs") === entry.origName ||
                        (path.basename(defFile) === "mod.rs" &&
                          path.basename(path.dirname(defFile)) === entry.origName);
                      if (defIsReexportedModule) {
                        const byMember = await bodyWithExtractorInternal(
                          extractor,
                          { ...params, budget: 0, file: defFile, target: { kind: "symbol", symbolSpec: memberSpec } },
                          kindScheme,
                          hopDepth + 1,
                          visitedReexports,
                        );
                        if (byMember.status === "ok") {
                          return finishOk({
                            ...byMember.result,
                            reexportedFrom: byMember.result.reexportedFrom ?? barrelOrigin,
                          });
                        }
                      }
                    }
                  }
                }
              } catch {
                // Fall through to same-crate sibling module lookup.
              }
            }

            // Step B: Same-crate sibling module fallback when `definition()` is
            // absent, empty, or pointed back to the barrel line.
            const siblingCandidates = resolveRustSiblingModuleFiles(canonFile, entry.pathSegments);
            for (const candidateFile of siblingCandidates) {
              const inner = await bodyWithExtractorInternal(
                extractor,
                { ...params, budget: 0, file: candidateFile, target: { kind: "symbol", symbolSpec: targetSymbolSpec } },
                kindScheme,
                hopDepth + 1,
                visitedReexports,
              );
              if (inner.status === "ok") {
                return finishOk({
                  ...inner.result,
                  reexportedFrom: inner.result.reexportedFrom ?? barrelOrigin,
                });
              }
            }
            if (memberSpec !== undefined) {
              const moduleCandidates = resolveRustSiblingModuleFiles(canonFile, entry.pathSegments, {
                treatLeafAsModule: true,
              });
              for (const candidateFile of moduleCandidates) {
                const inner = await bodyWithExtractorInternal(
                  extractor,
                  { ...params, budget: 0, file: candidateFile, target: { kind: "symbol", symbolSpec: memberSpec } },
                  kindScheme,
                  hopDepth + 1,
                  visitedReexports,
                );
                if (inner.status === "ok") {
                  return finishOk({
                    ...inner.result,
                    reexportedFrom: inner.result.reexportedFrom ?? barrelOrigin,
                  });
                }
              }
            }
          }
        }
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
          })),
          message: `multiple macro declarations match '${params.target.symbolSpec}' in ${params.file}`,
        };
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
  if (params.languageId === "rust" && params.target.kind === "symbol") {
    const parsedSpec = splitQualifiedCallableSpec(params.target.symbolSpec.trim());
    const macroMatches = findRustMacroDeclaredSymbols(lines, parsedSpec.name, parsedSpec.containers);
    const enclosingMacro = macroMatches.find(
      (m) =>
        target.defLine >= m.startLine0 + 1 &&
        target.defLine <= m.endLine0 + 1 &&
        (m.startLine0 + 1 < target.rangeStartLine || m.endLine0 + 1 > target.rangeEndLine),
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
    body: sliced.body,
    ...(imports !== undefined ? { imports } : {}),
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
