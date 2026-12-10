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
import { criticizeLangFor } from "../core/criticizeLang";
import { sliceFunction } from "../core/criticizeSlice";
import { attachRunStart, declarationHeadLine } from "../core/symbols";
import type { KindScheme } from "../core/tightenRatify";
import {
  resolveAnySymbolTarget,
  type AmbiguousCandidate,
  type AmbiguousResolvedTarget,
  type CallableSpec,
  type DocumentSymbolCapable,
  type OutlineSymbolKind,
} from "./addressing";
import { extractFileImports, type ImportsSlice } from "./importsSlice";
import { canonicalRoot } from "./paths";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES, splitNormalizedLines } from "./verbatimWindows";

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
  body: string;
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
  /** Raw disk text (unnumbered) for lines `startLine..endLine`. */
  body: string;
  /** Top-of-file imports slice when `--with-imports` is requested and the file has imports. */
  imports?: ImportsSlice;
  /** Populated ONLY when a Rust symbol resolves to >= 2 `#[cfg(...)]`-guarded arms. */
  variants?: BodyVariant[];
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
}

export type BodyOutcomeData =
  | { status: "ok"; result: BodyResult }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

export const DEFAULT_BODY_MAX_LINES = 0;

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
 *  guaranteeing the closing line of the LSP range is never lost. */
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
  let withDocStart0 = attachRunStart(getLine, head0, lineComments);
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
        if (
          opts.languageId !== "python" &&
          slicedStart0 < withDocStart0 &&
          !hasBlankLineBetween(lines, slicedStart0, withDocStart0)
        ) {
          withDocStart0 = slicedStart0;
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

/** Execute `c80 body` against a ready extractor. Callers in `c80d` must
 *  perform `ensureOpen` (under `withWrite`) and `disk.sync` before entering
 *  `pool.withRead` and hold `withRead` across this entire call. */
export async function bodyWithExtractor(
  extractor: DocumentSymbolCapable,
  params: BodyParams,
  kindScheme: KindScheme = "lsp",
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
  const imports = params.withImports === true ? extractFileImports(rawText, params.languageId) : undefined;

  const resolved = await resolveAnySymbolTarget(extractor, canonFile, params.target, kindScheme, params.languageId);
  if (resolved.status === "not-found") {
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
        return { status: "ok", result: merged };
      }
    }
    return { status: "ambiguous", candidates: resolved.candidates, message: resolved.message };
  }

  const target = resolved.target;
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

  return {
    status: "ok",
    result: {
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
    },
  };
}
