/**
 * Headless `c80 outline` core: turns LSP `documentSymbols(uri)` plus disk
 * source lines into a compact, body-free structural skeleton across Rust, Go,
 * TypeScript/JavaScript, and Python.
 *
 * Pure over an injected `DocumentSymbolCapable` seam so every language server
 * transport and unit-test fake shares identical filtering, visibility,
 * signature, docstring, and budget behavior.
 */
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import {
  RUST_CHAR_LIT_RE,
  createTsRegexLexState,
  hasLineBreakBetween,
  readWord,
  skipBlockComment,
  skipQuotedString,
  skipRustRawString,
  skipTsRegexLiteral,
  skipTsTemplate,
  tsLexOnCloseParen,
  tsLexOnIdent,
  tsLexOnIncDec,
  tsLexOnOpenParen,
  tsLexOnPunct,
  tsLexOnRegexPrefixPunct,
  tsLexOnValueEnd,
} from "../core/codeLiterals";
import { isGoExportedName, parseGoReceiverSymbol } from "../core/goExtraction";
import { bodyTextOfSpan, harvestBodyComments } from "../core/scaffold";
import { attachRunStart, declarationHeadLine } from "../core/symbols";
import type { KindScheme } from "../core/tightenRatify";
import {
  containerAliasesFor,
  effectiveRangeEndLine0,
  effectiveRangeStartLine0,
  isAnonymousSymbolName,
  isCSharpDeclaratorKind,
  isCSharpOperatorKind,
  isImportOrReexportNode,
  mapOutlineSymbolKind,
  matchCSharpOperatorTokenEnd,
  narrowAnySymbolCursor,
  parseCSharpDocSymbolWithSource,
  resolveCSharpDeclaratorContextInLines,
  rustImplHeadersMatch,
  skipCSharpStringOrChar,
  statementSliceAtCol,
  stripCSharpLineComment,
  stripLeadingCSharpAttributes,
  stripLeadingRustAttributes,
  stripLeadingTsDecorators,
  type DocumentSymbolCapable,
  type OutlineSymbolKind,
} from "./addressing";
import { collectLeadingTriviaComments, findAttachedLeadingTriviaStart } from "./bodyCore";
import { clampDocSummary, dedentDocLines, sliceUtf16Safe, summarizeDocLines } from "./docSummary";
import { languageForFile } from "./language";
import { findStrictLeadingTriviaStart } from "./leadingTrivia";
import { isIgnoredScanDir } from "./ignoreDirs";
import { canonicalRoot, isInsideWorkspace } from "./paths";
import { findTestSpans, isInSpans, isTestFilePath } from "./testSite";
import {
  scanRustWrapperMacros,
  type RustMacroHostContainer,
  type RustWrapperMacroItem,
} from "./rustMacros";

export type { OutlineSymbolKind };

export type OutlineCompactionStage = "docs-omitted" | "depth-collapsed";

export interface OutlineCompaction {
  /** Doc summaries shown / available on the printed symbols (stages that drop docs). */
  docsShown?: number;
  docsTotal?: number;
  stage: OutlineCompactionStage;
  budgetTokens: number;
  collapsedChildren?: number;
}

export interface OutlineSymbol {
  name: string;
  /** Addressing-ready name usable directly in `c80 body <file>::<qualifiedName>`
   *  and `c80 callers <file>::<qualifiedName>` (e.g. `Store::insert`, `Pool.get`). */
  qualifiedName: string;
  kind: OutlineSymbolKind;
  /** Compact single-line declaration signature from disk (body stripped). */
  signature: string;
  startLine: number;
  endLine: number;
  defLine: number;
  exported: boolean;
  /** Optional first non-empty summary line of attached doc comment (trimmed, <= 240 chars). */
  doc?: string;
  /** `--comments`: the whole attached doc comment, markers stripped, uncapped. */
  docText?: string;
  /** `--comments`, callables only: comments at the body's own depth, one entry
   *  per comment line, in source order. */
  bodyComments?: string[];
  /** `--comments`: present when `defLine` is test code by the rules of `--no-tests`. */
  isTest?: true;
  /** Count of collapsed nested members when depth-2 compaction omitted `children`. */
  childCount?: number;
  children?: OutlineSymbol[];
}

export interface OutlineResult {
  file: string;
  languageId: string;
  totalLines: number;
  symbols: OutlineSymbol[];
  truncated: boolean;
  omittedCount: number;
  compaction?: OutlineCompaction;
  /** Active `--match` regex pattern when filtered (omitted when unfiltered). */
  match?: string;
  /** Active `--kind` canonical filter list when filtered (omitted when unfiltered). */
  kinds?: OutlineSymbolKind[];
  /** True on an unfiltered empty Rust outline whose source contains inactive `#[cfg(...)]` items. */
  inactiveCfgHint?: boolean;
}

export interface OutlineParams {
  file: string;
  languageId: string;
  exportedOnly: boolean;
  depth: number;
  /** Non-negative token budget (0 = unlimited). */
  budget: number;
  /** True when the caller explicitly passed `--budget` (preserves strict
   *  top-level truncation without mutating retained docs or children). */
  budgetSpecified?: boolean;
  /** True when the caller explicitly passed `--depth` (forbids Tier 2
   *  depth-2 child collapsing during default compaction and bounds `--match`/`--kind`). */
  depthSpecified?: boolean;
  /** `--no-doc`: leave doc summaries out, so they cost no budget. */
  noDoc?: boolean;
  /** `--comments`: add `docText`, `bodyComments` and `isTest`. Callers pass `budget: 0`. */
  comments?: boolean;
  /** Folder names count towards `isTest` only below this root. */
  workspaceRoot?: string;
  /** Optional case-insensitive JavaScript regex pattern (`--match <regex>`). */
  match?: string;
  /** Optional canonical symbol kind filter (`--kind <kinds>`). */
  kinds?: readonly OutlineSymbolKind[];
}

export type OutlineOutcomeData =
  | { status: "ok"; result: OutlineResult }
  | { status: "not-found"; message: string };

export const DEFAULT_OUTLINE_DEPTH = 2;
export const DEFAULT_OUTLINE_BUDGET = 2000;
export const DEFAULT_OUTLINE_DIR_MAX_FILES = 60;
export const OUTLINE_SHELL_SAFE_BYTES = 9500;

export const OUTLINE_DIR_EXTENSIONS: ReadonlySet<string> = new Set([
  ".rs",
  ".go",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".cs",
]);

const OUTLINE_KIND_ALIASES = new Map<string, OutlineSymbolKind>([
  ["module", "module"],
  ["mod", "module"],
  ["class", "class"],
  ["struct", "struct"],
  ["interface", "interface"],
  ["trait", "trait"],
  ["enum", "enum"],
  ["type", "type"],
  ["impl", "impl"],
  ["function", "function"],
  ["fn", "function"],
  ["func", "function"],
  ["method", "method"],
  ["constructor", "constructor"],
  ["constant", "constant"],
  ["const", "constant"],
  ["variable", "variable"],
  ["var", "variable"],
  ["field", "field"],
  ["property", "field"],
  ["prop", "field"],
  ["reexport", "reexport"],
  ["import", "import"],
  ["macro", "macro"],
  ["other", "other"],
]);

export const VALID_OUTLINE_KIND_LIST =
  "fn, method, struct, enum, trait, interface, class, type, impl, const, field, module, reexport, constructor, variable, macro";

/** Parse comma-separated `--kind` values into canonical `OutlineSymbolKind`s. */
export function parseOutlineKindFilter(
  raw: string,
): { ok: true; kinds: Set<OutlineSymbolKind> } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      message: `--kind must not be empty; expected comma-separated kinds (${VALID_OUTLINE_KIND_LIST})`,
    };
  }
  const kinds = new Set<OutlineSymbolKind>();
  for (const part of trimmed.split(",")) {
    const token = part.trim().toLowerCase();
    if (token.length === 0) {
      return {
        ok: false,
        message: `invalid --kind '${raw}'; empty kind entry (expected comma-separated: ${VALID_OUTLINE_KIND_LIST})`,
      };
    }
    const mapped = OUTLINE_KIND_ALIASES.get(token);
    if (mapped === undefined) {
      return {
        ok: false,
        message: `invalid --kind '${part.trim()}'; expected one of: ${VALID_OUTLINE_KIND_LIST}`,
      };
    }
    kinds.add(mapped);
  }
  return { ok: true, kinds };
}

/** Compile a case-insensitive JavaScript `RegExp` for `c80 outline --match`. */
export function compileOutlineMatchPattern(
  raw: string,
): { ok: true; regex: RegExp; pattern: string } | { ok: false; message: string } {
  if (raw.length === 0) {
    return { ok: false, message: "--match pattern must not be empty" };
  }
  try {
    return { ok: true, regex: new RegExp(raw, "i"), pattern: raw };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, message: `invalid --match regex '${raw}': ${detail}` };
  }
}

/** Filter an outline symbol tree by `--match` regex (`name`, `qualifiedName`, or
 *  `signature`) and/or `--kind` set, retaining enclosing container nodes as
 *  structural context with ONLY matching children included. */
export function filterOutlineSymbols(
  symbols: readonly OutlineSymbol[],
  matchRegex?: RegExp,
  kindSet?: ReadonlySet<OutlineSymbolKind>,
): OutlineSymbol[] {
  if (matchRegex === undefined && (kindSet === undefined || kindSet.size === 0)) {
    return [...symbols];
  }
  const out: OutlineSymbol[] = [];
  for (const sym of symbols) {
    const matchOk =
      matchRegex === undefined ||
      matchRegex.test(sym.name) ||
      matchRegex.test(sym.qualifiedName) ||
      matchRegex.test(sym.signature);
    const kindOk = kindSet === undefined || kindSet.size === 0 || kindSet.has(sym.kind);
    const selfMatches = matchOk && kindOk;
    const filteredChildren =
      sym.children !== undefined && sym.children.length > 0
        ? filterOutlineSymbols(sym.children, matchRegex, kindSet)
        : [];
    if (filteredChildren.length > 0) {
      const next: OutlineSymbol = { ...sym, children: filteredChildren };
      delete next.childCount;
      out.push(next);
    } else if (selfMatches) {
      const next: OutlineSymbol = { ...sym };
      delete next.children;
      out.push(next);
    }
  }
  return out;
}

const MAX_HEADER_SCAN_LINES = 16;

const OUTLINE_CONTAINER_KINDS = new Set<OutlineSymbolKind>([
  "module",
  "class",
  "struct",
  "interface",
  "trait",
  "enum",
  "impl",
]);

function isTsLike(languageId: string): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

interface RawSymbolNode {
  name: string;
  detail?: string;
  kind: number;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  selectionRange?: { start: { line: number; character: number }; end: { line: number; character: number } };
  children: unknown[];
}

function asRange(
  raw: unknown,
): { start: { line: number; character: number }; end: { line: number; character: number } } | undefined {
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const r = raw as {
    start?: { line?: unknown; character?: unknown };
    end?: { line?: unknown; character?: unknown };
  };
  if (
    typeof r.start?.line !== "number" ||
    typeof r.start?.character !== "number" ||
    typeof r.end?.line !== "number" ||
    typeof r.end?.character !== "number"
  ) {
    return undefined;
  }
  return {
    start: { line: r.start.line, character: r.start.character },
    end: { line: r.end.line, character: r.end.character },
  };
}

function parseRawSymbolNode(raw: unknown): RawSymbolNode | undefined {
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw as {
    name?: unknown;
    detail?: unknown;
    kind?: unknown;
    range?: unknown;
    selectionRange?: unknown;
    children?: unknown;
    location?: { range?: unknown };
  };
  if (typeof obj.name !== "string" || typeof obj.kind !== "number") {
    return undefined;
  }
  const range = asRange(obj.range) ?? asRange(obj.location?.range);
  if (range === undefined) {
    return undefined;
  }
  const selectionRange = asRange(obj.selectionRange);
  return {
    name: obj.name,
    ...(typeof obj.detail === "string" ? { detail: obj.detail } : {}),
    kind: obj.kind,
    range,
    ...(selectionRange !== undefined ? { selectionRange } : {}),
    children: Array.isArray(obj.children) ? obj.children : [],
  };
}

/** Parse top-level Python `__all__ = [...]` or `__all__ = (...)` literal entries.
 *  Returns `undefined` when `__all__` is not declared at module top level. */
export function extractPythonDunderAll(lines: readonly string[]): Set<string> | undefined {
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^__all__(?:\s*:\s*[^=]+)?\s*=/.test(lines[i])) {
      startIdx = i;
      break;
    }
  }
  if (startIdx < 0) {
    return undefined;
  }
  const eqPos = lines[startIdx].indexOf("=");
  const chunkLines = [lines[startIdx].slice(eqPos + 1)];
  for (let i = startIdx + 1; i < Math.min(lines.length, startIdx + 80); i++) {
    chunkLines.push(lines[i]);
  }
  const text = chunkLines.join("\n");
  let idx = 0;
  while (idx < text.length && /\s/.test(text[idx])) {
    idx++;
  }
  const open = text[idx];
  const close = open === "[" ? "]" : open === "(" ? ")" : undefined;
  if (close === undefined) {
    return undefined;
  }
  idx++;
  const names = new Set<string>();
  let depth = 1;
  while (idx < text.length && depth > 0) {
    const ch = text[idx];
    if (ch === "#") {
      const nl = text.indexOf("\n", idx);
      idx = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = idx + 1;
      idx++;
      while (idx < text.length && text[idx] !== quote) {
        if (text[idx] === "\\") {
          idx += 2;
        } else {
          idx++;
        }
      }
      if (idx < text.length && text[idx] === quote) {
        const entry = text.slice(start, idx).trim();
        if (entry.length > 0) {
          names.add(entry);
        }
        idx++;
      }
      continue;
    }
    if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
    }
    idx++;
  }
  return names;
}

/** Collect top-level TypeScript/JS bottom-of-file named exports (`export { A, B }`,
 *  `export default Name`) so symbols exported after their declaration keep
 *  `exported: true`. */
export function extractTsExplicitExports(lines: readonly string[]): Set<string> {
  const exported = new Set<string>();
  const joined = lines.join("\n");
  const namedRe = /^\s*export\s+(?:type\s+)?\{([^}]+)\}(?!\s*from\b)/gm;
  for (const m of joined.matchAll(namedRe)) {
    const body = m[1];
    for (const part of body.split(",")) {
      const cleaned = part
        .replace(/\/\/[^\n]*/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .trim();
      if (cleaned.length === 0) {
        continue;
      }
      const orig = cleaned.replace(/^type\s+/, "").split(/\s+as\s+/)[0]?.trim();
      if (orig !== undefined && /^[A-Za-z_$][\w$]*$/.test(orig)) {
        exported.add(orig);
      }
    }
  }
  const defaultRe = /^\s*export\s+default\s+([A-Za-z_$][\w$]*)\s*;?\s*$/gm;
  for (const m of joined.matchAll(defaultRe)) {
    exported.add(m[1]);
  }
  return exported;
}

function findPythonHeaderEndLine(lines: readonly string[], defLine0: number, endLine0: number): number {
  const limit = Math.min(lines.length - 1, endLine0, defLine0 + MAX_HEADER_SCAN_LINES);
  let depth = 0;
  let quote: string | undefined;
  for (let l = defLine0; l <= limit; l++) {
    const line = lines[l];
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote !== undefined) {
        if (ch === "\\" && quote.length === 1) {
          i++;
          continue;
        }
        if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          quote = undefined;
        }
        continue;
      }
      if (ch === "#") {
        break;
      }
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        quote = line.slice(i, i + 3);
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
      } else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) {
        depth--;
      } else if (ch === ":" && depth === 0) {
        return l;
      }
    }
  }
  return defLine0;
}

/** An attached doc comment, delimiters off but not yet cleaned or summarised. */
type AttachedDoc =
  /** A run of line comments, openers off. `prose` blanks what a summary must
   *  skip (code samples) and is absent when that is nothing. */
  | { kind: "lines"; lines: string[]; prose?: string[] }
  /** The interior of a block comment. */
  | { kind: "block"; lines: string[] }
  /** The interior of a multi-line Python docstring. */
  | { kind: "docstring"; lines: string[] }
  /** A docstring opened and closed on one line. */
  | { kind: "inline"; text: string }
  /** C# `///` lines as written. */
  | { kind: "xml"; lines: string[] };

function findPythonBodyDocstring(lines: readonly string[], defLine0: number, endLine0: number): AttachedDoc | undefined {
  const headerEnd0 = findPythonHeaderEndLine(lines, defLine0, endLine0);
  const limit = Math.min(lines.length - 1, endLine0);
  let lineIdx = headerEnd0 + 1;
  while (lineIdx <= limit) {
    const trimmed = lines[lineIdx].trim();
    // Python's lexer strips comments before attaching `__doc__`, so `#` lines
    // between `def ...:` and the docstring still yield a real docstring.
    if (trimmed === "" || trimmed.startsWith("#")) {
      lineIdx++;
      continue;
    }
    break;
  }
  if (lineIdx > limit) {
    return undefined;
  }
  const firstTrimmed = lines[lineIdx].trim();
  const tripleMatch = /^(?:[rRbBuUfF]{0,2})("""|''')([\s\S]*)$/.exec(firstTrimmed);
  if (tripleMatch !== null) {
    const delim = tripleMatch[1];
    const rest = tripleMatch[2];
    const closeIdx = rest.indexOf(delim);
    if (closeIdx >= 0) {
      return { kind: "inline", text: rest.slice(0, closeIdx) };
    }
    const docLines = [rest];
    for (let j = lineIdx + 1; j <= limit; j++) {
      const endPos = lines[j].indexOf(delim);
      if (endPos >= 0) {
        docLines.push(lines[j].slice(0, endPos));
        break;
      }
      docLines.push(lines[j]);
    }
    return { kind: "docstring", lines: docLines };
  }
  // Single-line string literal docstring (`"Summary."` or `'Summary.'`)
  const singleMatch = /^(?:[rRbBuUfF]{0,2})(["'])((?:\\.|(?!\1).)+)\1\s*(?:#.*)?$/.exec(firstTrimmed);
  if (singleMatch !== null) {
    return { kind: "inline", text: singleMatch[2] };
  }
  return undefined;
}

/** Summarise the already-delimited interior lines of a top-level block comment,
 *  skipping leading `@tag` lines (or using the first one as fallback). */
function extractBlockDocSummaryFromLines(contentLines: readonly string[]): string | undefined {
  const stripped = contentLines.map((line, i) => line.trim().replace(i === 0 ? /^\*+/ : /^\*\s?/, "").trim());
  const proseStart = stripped.findIndex((line) => line.length > 0 && !line.startsWith("@"));
  return proseStart >= 0
    ? summarizeDocLines(stripped.slice(proseStart))
    : clampDocSummary(stripped.find((line) => line.length > 0) ?? "");
}

/** C# XML doc markup as plain text: references become names, block tags become
 *  paragraph breaks, entities are decoded. */
function csharpXmlToText(xml: string): string {
  return xml
    .replace(
      /<(see|seealso)\b([^>]*?)(?<!\/)>([\s\S]*?)<\/\1\s*>/gi,
      (_full, _tag, attrs: string, inner: string) => {
        if (inner.trim().length > 0) {
          return inner;
        }
        const cref = /\bcref\s*=\s*["'](?:[A-Z]:)?([^"']+)["']/i.exec(attrs);
        if (cref !== null) {
          return cref[1];
        }
        const langword = /\blangword\s*=\s*["']([^"']+)["']/i.exec(attrs);
        return langword !== null ? langword[1] : "";
      },
    )
    .replace(/<(?:see|seealso)\b[^>]*\bcref\s*=\s*["'](?:[A-Z]:)?([^"']+)["'][^>]*\/>/gi, "$1")
    .replace(/<(?:see|seealso)\b[^>]*\blangword\s*=\s*["']([^"']+)["'][^>]*\/>/gi, "$1")
    .replace(/<(?:paramref|typeparamref)\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*\/?>/gi, "$1")
    .replace(/<\/?(?:para|br|list|item|code|param|typeparam|returns|exception|remarks|example)\b[^>]*>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** The text of every section of a C# XML doc comment. A section that documents
 *  a named thing keeps the name: `<param name="n">` reads `n: ...`. */
function csharpXmlDocText(rawDocLines: readonly string[]): string[] {
  const body = rawDocLines
    .map((line) => line.trim().replace(/^\/\/\/ ?/, ""))
    .join("\n")
    .replace(
      /<(?:param|typeparam|exception)\b[^>]*?\b(?:name|cref)\s*=\s*["'](?:[A-Z]:)?([^"']+)["'][^>]*(?<!\/)>\s*/gi,
      "\n\n$1: ",
    )
    .replace(/<\/?(?:summary|value)\b[^>]*>/gi, "\n\n");
  return csharpXmlToText(body).split("\n");
}

/** Summarise contiguous C# `///` XML doc lines, converting `<see cref="X"/>` / `<seealso>` / `<paramref>` references
 *  to plain names, splitting `<para>` paragraphs, stripping remaining XML tags,
 *  and clamping to 240 chars. */
export function extractCSharpXmlDocSummary(rawDocLines: readonly string[]): string | undefined {
  if (rawDocLines.length === 0) {
    return undefined;
  }
  const body = rawDocLines
    .map((line) => line.trim().replace(/^\/\/\/[ \t]?/, ""))
    .join("\n");
  const summaryMatch = /<summary(?:\s+[^>]*?)?(?<!\/)>([\s\S]*?)<\/summary>/i.exec(body);
  if (summaryMatch === null && /<summary\b[^>]*\/>/i.test(body)) {
    return undefined;
  }
  return summarizeDocLines(csharpXmlToText(summaryMatch !== null ? summaryMatch[1] : body).split("\n"));
}

/** Find the first top-level `=>` expression-body operator in a C# declaration
 *  (outside strings, verbatim/raw/interpolated literals, comments, `operator <`,
 *  parens, brackets, angles, and braces), or -1. */
export function findCSharpTopLevelArrow(text: string): number {
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let brace = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    const strEnd = skipCSharpStringOrChar(text, i);
    if (strEnd >= 0) {
      i = strEnd - 1;
      continue;
    }
    const atTop = paren === 0 && bracket === 0 && angle === 0 && brace === 0;
    if (atTop) {
      const opEnd = matchCSharpOperatorTokenEnd(text, i);
      if (opEnd > i) {
        i = opEnd - 1;
        continue;
      }
      if (ch === "=" && next === ">") {
        return i;
      }
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "<" && paren === 0 && bracket === 0 && brace === 0) angle += 1;
    else if (ch === ">" && angle > 0 && text[i - 1] !== "=") angle -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
  }
  return -1;
}

/** The doc comments attached to a declaration, best candidate first: Python
 *  body docstrings, and Rust/Go/TS/C# header comments across multi-line
 *  attributes/decorators. The one place that decides what counts as attached. */
function findAttachedDocs(
  lines: readonly string[],
  defLine0: number,
  endLine0: number,
  languageId: string,
): AttachedDoc[] {
  if (defLine0 < 0 || defLine0 >= lines.length) {
    return [];
  }

  if (languageId === "python") {
    const bodyDoc = findPythonBodyDocstring(lines, defLine0, endLine0);
    // An empty one-line docstring still counts as no docstring.
    if (bodyDoc !== undefined && summarizeAttachedDoc(bodyDoc) !== undefined) {
      return [bodyDoc];
    }
    const triviaStart0 = findAttachedLeadingTriviaStart(lines, defLine0, languageId, false);
    if (triviaStart0 >= defLine0) {
      return [];
    }
    const hashLines: string[] = [];
    for (const comment of collectLeadingTriviaComments(lines, triviaStart0, defLine0, languageId, false)) {
      if (comment.kind === "line") {
        const text = comment.text.replace(/^#+/, "");
        if (!/^(?:type:|noqa\b|pyright:|pylint:|pragma:)/i.test(text.trim())) {
          hashLines.push(text);
        }
      }
    }
    return [{ kind: "lines", lines: hashLines }];
  }

  const triviaStart0 = findAttachedLeadingTriviaStart(lines, defLine0, languageId, true);
  if (triviaStart0 >= defLine0) {
    return [];
  }

  const comments = collectLeadingTriviaComments(lines, triviaStart0, defLine0, languageId, true);
  const docs: AttachedDoc[] = [];

  if (languageId === "rust" || languageId === "go") {
    const isRust = languageId === "rust";
    let run = { kind: "lines" as const, lines: [] as string[], prose: [] as string[] };
    for (const comment of comments) {
      if (comment.kind === "line") {
        if (isRust ? /^\/\/\/(?!\/)/.test(comment.text) : !/^\/\/(?:[a-z0-9]+:[a-z0-9]|nolint\b|line\s|extern\s|export\s|\+build\b)/.test(comment.text)) {
          const text = comment.text.slice(isRust ? 3 : 2);
          run.lines.push(text);
          // Tab-indented Go comment lines are code samples, not prose.
          run.prose.push(!isRust && text.startsWith("\t") ? "" : text);
        }
      } else if (!isRust || comment.isJsDoc) {
        docs.push(run, { kind: "block", lines: comment.lines });
        run = { kind: "lines", lines: [], prose: [] };
      }
    }
    docs.push(run);
  } else if (isTsLike(languageId)) {
    for (const comment of comments) {
      if (comment.kind === "block" && comment.isJsDoc) {
        docs.push({ kind: "block", lines: comment.lines });
      }
    }
  } else if (languageId === "csharp") {
    const xmlLines: string[] = [];
    for (const comment of comments) {
      if (comment.kind === "line" && /^\/\/\/(?!\/)/.test(comment.text)) {
        xmlLines.push(comment.text);
      }
    }
    docs.push({ kind: "xml", lines: xmlLines });
  }
  return docs;
}

function summarizeAttachedDoc(doc: AttachedDoc): string | undefined {
  switch (doc.kind) {
    case "lines":
      return summarizeDocLines(doc.prose ?? doc.lines);
    case "docstring":
      return summarizeDocLines(doc.lines);
    case "inline":
      return clampDocSummary(doc.text);
    case "block":
      return extractBlockDocSummaryFromLines(doc.lines);
    case "xml":
      return extractCSharpXmlDocSummary(doc.lines);
  }
}

/** Summarise (`summarizeDocLines`) the attached doc comment of a declaration. */
export function extractAttachedDocSummary(
  lines: readonly string[],
  defLine0: number,
  endLine0: number,
  languageId: string,
): string | undefined {
  return firstDefined(findAttachedDocs(lines, defLine0, endLine0, languageId), summarizeAttachedDoc);
}

function firstDefined<T, R>(items: readonly T[], read: (item: T) => R | undefined): R | undefined {
  for (const item of items) {
    const value = read(item);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function attachedDocText(doc: AttachedDoc): string | undefined {
  switch (doc.kind) {
    case "lines":
      // One space after the opener is part of the marker; a Go code sample has a tab instead.
      return dedentDocLines(doc.lines.map((line) => line.replace(/^ /, "")));
    case "docstring":
      return dedentDocLines(doc.lines, true);
    case "inline":
      return dedentDocLines([doc.text]);
    case "xml":
      return dedentDocLines(csharpXmlDocText(doc.lines));
    case "block": {
      // A ` * ` gutter is syntax only when the comment is drawn with one.
      const guttered = /^\s*\*/.test(doc.lines.slice(1).find((line) => line.trim() !== "") ?? "");
      return dedentDocLines(
        doc.lines.map((line, i) => (i === 0 || guttered ? line.replace(/^\s*\* ?/, "") : line)),
        true,
      );
    }
  }
}

/** The whole attached doc comment (`--comments`), found the way `doc` is.
 *  TypeScript/JavaScript with no JSDoc also takes the `//` run directly above
 *  the declaration, which `doc` ignores. */
export function extractAttachedDocText(
  lines: readonly string[],
  defLine0: number,
  endLine0: number,
  languageId: string,
): string | undefined {
  const text = firstDefined(findAttachedDocs(lines, defLine0, endLine0, languageId), attachedDocText);
  if (text !== undefined || !isTsLike(languageId) || defLine0 <= 0 || defLine0 >= lines.length) {
    return text;
  }
  // `attachRunStart` stops at a blank line; a heading above one is not a doc.
  const runStart0 = attachRunStart((idx) => lines[idx] ?? "", defLine0);
  const start0 = findStrictLeadingTriviaStart(lines, runStart0, defLine0, languageId, true);
  let run: string[] = [];
  for (const comment of collectLeadingTriviaComments(lines, start0, defLine0, languageId, true)) {
    if (comment.kind === "block") {
      run = [];
    } else if (!TS_DIRECTIVE_COMMENT_RE.test(comment.text)) {
      run.push(comment.text.replace(/^\/+/, ""));
    }
  }
  return dedentDocLines(run);
}

/** `//` lines addressed to a tool, not a reader. */
const TS_DIRECTIVE_COMMENT_RE = /^\/\/+\s*(?:@ts-|eslint-|prettier-ignore|biome-ignore|#(?:end)?region\b)/;

function collapseSignatureWhitespace(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",")
    .trim();
}

function skipBalancedBrace(text: string, openIdx: number, languageId: string): number {
  const isRust = languageId === "rust";
  const allowBacktick = isTsLike(languageId) || languageId === "go";
  let depth = 0;
  let quote: string | undefined;
  for (let i = openIdx; i < text.length; i++) {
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
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(text, i, isRust);
      continue;
    }
    if (ch === '"' || ch === "'" || (ch === "`" && allowBacktick)) {
      if (ch === "'" && isRust) {
        const charLit = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
        if (charLit !== null) {
          i += charLit[0].length - 1;
        }
        continue;
      }
      quote = ch;
      continue;
    }
    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Strip comments from a short header prefix so syntactic checks right before
 *  an opening `{` are unaffected by interspersed `//` or `/* ... *\/` comments. */
function scrubHeaderPrefixComments(prefix: string, languageId: string): string {
  const isRust = languageId === "rust";
  const allowBacktick = isTsLike(languageId) || languageId === "go";
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i];
    const next = prefix[i + 1] ?? "";
    if (quote !== undefined) {
      out += ch;
      if (ch === "\\" && quote !== "`" && i + 1 < prefix.length) {
        out += prefix[i + 1];
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = prefix.indexOf("\n", i + 2);
      out += " ";
      i = nl < 0 ? prefix.length : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      out += " ";
      i = skipBlockComment(prefix, i, isRust);
      continue;
    }
    if (ch === '"' || ch === "'" || (ch === "`" && allowBacktick)) {
      if (ch === "'" && isRust) {
        const charLit = RUST_CHAR_LIT_RE.exec(prefix.slice(i, i + 16));
        if (charLit !== null) {
          out += charLit[0];
          i += charLit[0].length - 1;
        } else {
          out += ch;
        }
        continue;
      }
      quote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Syntactically decide whether a top-level `{` after a callable's parameter
 *  list starts an inline return/type expression rather than a function body.
 *  Never probes into a function body. */
function isInlineTypeBrace(rawChunk: string, braceIdx: number, languageId: string): boolean {
  if (languageId === "rust") {
    return false;
  }
  const cleaned = scrubHeaderPrefixComments(rawChunk.slice(0, braceIdx), languageId).trimEnd();
  if (languageId === "go") {
    return /\b(?:interface|struct)$/.test(cleaned);
  }
  if (isTsLike(languageId)) {
    return /(?:[:|&?]|=>)$/.test(cleaned) || /\b(?:extends|typeof|readonly|keyof|infer|is)$/.test(cleaned);
  }
  return false;
}

function stripTrailingLineComment(line: string, languageId: string): string {
  if (languageId === "csharp") {
    return stripCSharpLineComment(line);
  }
  const isPython = languageId === "python";
  const isRust = languageId === "rust";
  const allowBacktick = isTsLike(languageId) || languageId === "go";
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== undefined) {
      if (ch === "\\" && quote !== "`") {
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || (allowBacktick && ch === "`")) {
      // Avoid mistaking Rust lifetimes (`'a`, `'static`) for char literals.
      if (ch === "'" && isRust) {
        const charLit = RUST_CHAR_LIT_RE.exec(line.slice(i, i + 16));
        if (charLit !== null) {
          i += charLit[0].length - 1;
        }
        continue;
      }
      quote = ch;
      continue;
    }
    if (isPython && ch === "#") {
      return line.slice(0, i).trimEnd();
    }
    if (!isPython && ch === "/" && line[i + 1] === "/") {
      return line.slice(0, i).trimEnd();
    }
  }
  return line;
}

/** Find the first top-level `{` in a C# declaration line outside strings,
 *  comments, parenthesized expressions, and `[Attribute(...)]` brackets. */
function findCSharpTopLevelOpenBrace(text: string): number {
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    const strEnd = skipCSharpStringOrChar(text, i);
    if (strEnd >= 0) {
      i = strEnd - 1;
      continue;
    }
    if (paren === 0 && bracket === 0 && ch === "{") {
      return i;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
  }
  return -1;
}

/** Extract a compact single-line declaration signature from disk lines,
 *  stripping function/type bodies so no implementation internals leak. */
export function extractCompactSignature(
  lines: readonly string[],
  defLine0: number,
  endLine0: number,
  kind: OutlineSymbolKind,
  languageId: string,
  fallbackName: string,
): string {
  if (defLine0 < 0 || defLine0 >= lines.length) {
    return fallbackName;
  }

  if (languageId === "python") {
    if (kind === "class" || kind === "function" || kind === "method" || kind === "constructor") {
      const limit = Math.min(lines.length - 1, endLine0, defLine0 + MAX_HEADER_SCAN_LINES);
      const headerEnd0 = findPythonHeaderEndLine(lines, defLine0, limit);
      const parts: string[] = [];
      for (let l = defLine0; l <= headerEnd0; l++) {
        parts.push(stripTrailingLineComment(lines[l], languageId));
      }
      const joined = parts.join(" ");
      // Trim anything after the header-terminating `:` (e.g. one-line `def f(): return 1`).
      let depth = 0;
      let quote: string | undefined;
      let colonIdx = -1;
      for (let i = 0; i < joined.length; i++) {
        const ch = joined[i];
        if (quote !== undefined) {
          if (ch === "\\") {
            i++;
          } else if (ch === quote) {
            quote = undefined;
          }
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          continue;
        }
        if (ch === "(" || ch === "[" || ch === "{") depth++;
        else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth--;
        else if (ch === ":" && depth === 0) {
          colonIdx = i;
          break;
        }
      }
      const slice = colonIdx >= 0 ? joined.slice(0, colonIdx + 1) : joined;
      return collapseSignatureWhitespace(slice) || fallbackName;
    }
    const single = collapseSignatureWhitespace(stripTrailingLineComment(lines[defLine0], languageId));
    return single || fallbackName;
  }

  // Non-container leaf declarations (`type`, `constant`, `variable`, `field`).
  // C# operators (`kind === "other"` with `\boperator\b`) route through the
  // multi-line header scanner below so multi-line parameter lists stay intact.
  const isCSharpOperator =
    languageId === "csharp" &&
    kind === "other" &&
    (/\boperator\b/.test(fallbackName) || /\boperator\b/.test(lines[defLine0] ?? ""));
  if (
    !isCSharpOperator &&
    (kind === "type" || kind === "constant" || kind === "variable" || kind === "field" || kind === "other")
  ) {
    let rawLine = stripTrailingLineComment(lines[defLine0], languageId);
    if (languageId === "csharp") {
      const arrowIdx = findCSharpTopLevelArrow(rawLine);
      if (arrowIdx >= 0) {
        rawLine = rawLine.slice(0, arrowIdx);
      }
    }
    if (endLine0 > defLine0) {
      const openBrace = languageId === "csharp" ? findCSharpTopLevelOpenBrace(rawLine) : rawLine.indexOf("{");
      if (openBrace >= 0) {
        return collapseSignatureWhitespace(rawLine.slice(0, openBrace)) || fallbackName;
      }
    }
    return collapseSignatureWhitespace(rawLine) || fallbackName;
  }

  const limit = Math.min(lines.length - 1, endLine0, defLine0 + MAX_HEADER_SCAN_LINES);
  const rawChunk = lines.slice(defLine0, limit + 1).join("\n");
  const tsLike = isTsLike(languageId);
  const isContainer = OUTLINE_CONTAINER_KINDS.has(kind);
  const isTsDefaultArrow =
    tsLike &&
    !isContainer &&
    /^\s*export\s+default\b/.test(rawChunk) &&
    !/^\s*export\s+default\s+(?:async\s+)?function\b/.test(rawChunk);

  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let brace = 0;
  let seenParamParen = false;
  let seenAssign = false;
  let quote: string | undefined;
  let stopIdx = rawChunk.length;

  for (let i = 0; i < rawChunk.length; i++) {
    const ch = rawChunk[i];
    const next = rawChunk[i + 1] ?? "";
    if (quote !== undefined) {
      if (ch === "\\" && quote !== "`") {
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = rawChunk.indexOf("\n", i + 2);
      i = nl < 0 ? rawChunk.length : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(rawChunk, i, languageId === "rust");
      continue;
    }
    if (languageId === "csharp") {
      const strEnd = skipCSharpStringOrChar(rawChunk, i);
      if (strEnd >= 0) {
        i = strEnd - 1;
        continue;
      }
    } else if (ch === '"' || ch === "'" || (ch === "`" && (tsLike || languageId === "go"))) {
      // Avoid mistaking Rust lifetime `'a` for a char literal.
      if (ch === "'" && languageId === "rust") {
        const charLit = RUST_CHAR_LIT_RE.exec(rawChunk.slice(i, i + 16));
        if (charLit !== null) {
          i += charLit[0].length - 1;
        }
        continue;
      }
      quote = ch;
      continue;
    }

    const atTop = paren === 0 && bracket === 0 && angle === 0 && brace === 0;

    if (atTop && languageId === "csharp") {
      const opEnd = matchCSharpOperatorTokenEnd(rawChunk, i);
      if (opEnd > i) {
        i = opEnd - 1;
        continue;
      }
    }

    if (atTop && ch === "=" && next === ">") {
      if (languageId === "csharp" && !isContainer) {
        stopIdx = i;
        break;
      }
      if (tsLike && !isContainer && (seenAssign || isTsDefaultArrow)) {
        stopIdx = i + 2;
        break;
      }
      i++;
      continue;
    }

    if (atTop && ch === "=" && next !== "=" && rawChunk[i - 1] !== "!" && rawChunk[i - 1] !== "<" && rawChunk[i - 1] !== ">") {
      seenAssign = true;
      continue;
    }

    if (ch === "(") {
      paren++;
      continue;
    }
    if (ch === ")" && paren > 0) {
      paren--;
      if (paren === 0 && bracket === 0 && angle === 0 && brace === 0) {
        seenParamParen = true;
      }
      continue;
    }
    if (ch === "[") {
      bracket++;
      continue;
    }
    if (ch === "]" && bracket > 0) {
      bracket--;
      continue;
    }
    // Go generics use `[...]` rather than `<...>`; skipping angle tracking in
    // Go keeps directional channel operators (`<-chan` / `chan<-`) from
    // corrupting top-level body brace detection.
    if (languageId !== "go") {
      if (ch === "<" && paren === 0 && bracket === 0 && brace === 0) {
        angle++;
        continue;
      }
      if (ch === ">" && angle > 0 && rawChunk[i - 1] !== "-" && rawChunk[i - 1] !== "=") {
        angle--;
        continue;
      }
    }

    if (ch === "{") {
      if (atTop) {
        if (isContainer) {
          stopIdx = i;
          break;
        }
        if (seenParamParen) {
          if (isInlineTypeBrace(rawChunk, i, languageId)) {
            const closeBrace = skipBalancedBrace(rawChunk, i, languageId);
            if (closeBrace >= 0) {
              i = closeBrace;
              continue;
            }
          }
          stopIdx = i;
          break;
        }
      }
      brace++;
      continue;
    }
    if (ch === "}" && brace > 0) {
      brace--;
      continue;
    }
    if (ch === ";" && atTop && (isContainer || seenParamParen)) {
      stopIdx = i + 1;
      break;
    }
  }

  // Strip any inline `// ...` or `/* ... */` comments within the captured header.
  const captured = rawChunk
    .slice(0, stopIdx)
    .split("\n")
    .map((line) => stripTrailingLineComment(line, languageId))
    .join(" ");
  return collapseSignatureWhitespace(captured) || fallbackName;
}

function isRustPubLine(line: string): boolean {
  return /^pub(?:\s*\([^)]*\))?\b/.test(stripLeadingRustAttributes(line));
}

function isRustTraitImpl(rawName: string, headLine: string): boolean {
  return (
    /\bfor\b/.test(rawName) ||
    /^(?:(?:default|unsafe)\s+)*impl(?:\s*<[^>]*>)?\s+.*\bfor\b/.test(stripLeadingRustAttributes(headLine))
  );
}

function rustImplTraitName(rawName: string): string | undefined {
  const cleaned = rawName.trim().replace(/^(?:(?:default|unsafe)\s+)*impl\b/, "").trim();
  const forMatch = /^(.+?)\s+for\s+(.+)$/.exec(cleaned);
  if (forMatch === null) {
    return undefined;
  }
  return containerAliasesFor(forMatch[1]).primary;
}

const CS_MODIFIER_KEYWORDS = new Set([
  "public",
  "protected",
  "internal",
  "private",
  "file",
  "static",
  "readonly",
  "sealed",
  "abstract",
  "virtual",
  "override",
  "new",
  "partial",
  "unsafe",
  "extern",
  "async",
  "volatile",
  "const",
  "required",
  "ref",
  "scoped",
]);

/** Decide C# `--exported` visibility from leading declaration modifiers and
 *  parent container kind: `public`, `protected`, and `protected internal` (plus
 *  implicit interface/enum members) are exported; `private`, `internal`,
 *  `private protected`, C# 11 `file`-scoped types, and implicit-`internal`
 *  top-level types are not. */
export function isCSharpExported(
  headLine: string,
  parent?: { kind: OutlineSymbolKind; exported: boolean },
): boolean {
  if (parent !== undefined && !parent.exported) {
    return false;
  }
  const stripped = stripLeadingCSharpAttributes(headLine);
  const mods = new Set<string>();
  let rest = stripped;
  for (;;) {
    const m = /^([a-z]+)(?=\s|$)/.exec(rest);
    if (m === null || !CS_MODIFIER_KEYWORDS.has(m[1])) {
      break;
    }
    mods.add(m[1]);
    rest = rest.slice(m[0].length).trimStart();
  }
  if (mods.has("file") || mods.has("private")) {
    return false;
  }
  if (mods.has("public") || mods.has("protected")) {
    return true;
  }
  if (mods.has("internal")) {
    return false;
  }
  return parent !== undefined && (parent.kind === "interface" || parent.kind === "enum");
}

interface BuiltOutlineNode {
  sym: OutlineSymbol;
  rawName: string;
  csTypeParams?: string;
  csParamList?: string;
  isCsOperator?: boolean;
  startChar: number;
  children: BuiltOutlineNode[];
}

function computeExportedFlag(opts: {
  languageId: string;
  kind: OutlineSymbolKind;
  name: string;
  rawName: string;
  headLine: string;
  parent?: { kind: OutlineSymbolKind; exported: boolean };
  pyDunderAll?: ReadonlySet<string>;
  tsExplicitExports?: ReadonlySet<string>;
  rustTopExported?: ReadonlyMap<string, boolean>;
}): boolean {
  const { languageId, kind, name, rawName, headLine, parent, pyDunderAll, tsExplicitExports, rustTopExported } = opts;

  if (languageId === "go") {
    return isGoExportedName(name);
  }

  if (languageId === "rust") {
    if (kind === "impl") {
      if (isRustTraitImpl(rawName, headLine)) {
        const targetType = containerAliasesFor(rawName).primary;
        const traitName = rustImplTraitName(rawName);
        const typeKnownPrivate = rustTopExported?.get(targetType) === false;
        const traitKnownPrivate = traitName !== undefined && rustTopExported?.get(traitName) === false;
        return !(typeKnownPrivate && traitKnownPrivate);
      }
      // Inherent `impl` visibility is finalized from its children after building them.
      return false;
    }
    if (parent !== undefined) {
      if (parent.kind === "trait" || parent.kind === "enum") {
        return parent.exported;
      }
      if (parent.kind === "impl" && parent.exported && isRustTraitImpl(rawName, headLine)) {
        return true;
      }
      return isRustPubLine(headLine);
    }
    return isRustPubLine(headLine);
  }

  if (isTsLike(languageId)) {
    const trimmed = stripLeadingTsDecorators(headLine);
    if (parent !== undefined) {
      if (parent.kind === "module") {
        return /^export\b/.test(trimmed);
      }
      if (!parent.exported) {
        return false;
      }
      if (/^(?:private\b|#)/.test(trimmed) || name.startsWith("#")) {
        return false;
      }
      return true;
    }
    return (
      /^export\b/.test(trimmed) ||
      /^(?:module\.)?exports\b/.test(trimmed) ||
      (tsExplicitExports?.has(name) ?? false)
    );
  }

  if (languageId === "python") {
    if (parent !== undefined) {
      if (!parent.exported) {
        return false;
      }
      if (name.startsWith("__") && name.endsWith("__") && name.length > 4) {
        return true;
      }
      return !name.startsWith("_");
    }
    if (pyDunderAll !== undefined) {
      return pyDunderAll.has(name);
    }
    return !name.startsWith("_");
  }

  if (languageId === "csharp") {
    return isCSharpExported(headLine, parent);
  }

  return true;
}

/** Render one outline symbol (and its children) into display lines. Shared by
 *  text formatting and `--budget` token estimation so both measure identical text. */
export function renderOutlineSymbolLines(sym: OutlineSymbol, indentLevel = 1): string[] {
  const indent = "  ".repeat(indentLevel);
  const memberSuffix =
    sym.childCount !== undefined &&
    sym.childCount > 0 &&
    (sym.children === undefined || sym.children.length === 0)
      ? `  (${sym.childCount} ${sym.childCount === 1 ? "member" : "members"})`
      : "";
  const out = [
    `${indent}L${sym.startLine}-L${sym.endLine}  ${sym.signature}${memberSuffix}${outlineDocSuffix(sym.doc)}`,
  ];
  if (sym.children !== undefined) {
    for (const child of sym.children) {
      out.push(...renderOutlineSymbolLines(child, indentLevel + 1));
    }
  }
  return out;
}

export function formatOutlineCompactionFooter(compaction: OutlineCompaction): string {
  const { stage, budgetTokens, collapsedChildren = 0, docsShown = 0, docsTotal = 0 } = compaction;
  const partialDocs = docsShown > 0 && docsShown < docsTotal ? `${docsTotal - docsShown} of ${docsTotal} doc summaries omitted` : "";
  let detail: string;
  if (stage === "docs-omitted") {
    detail = partialDocs || "doc summaries omitted";
  } else {
    const members = collapsedChildren === 1 ? "member" : "members";
    detail = `${collapsedChildren > 0 ? `${collapsedChildren} ` : ""}depth-2 ${members} collapsed`;
    detail += partialDocs ? `, ${partialDocs}` : "";
  }
  return `... (compacted: ${detail} to fit ${budgetTokens}-token budget; filter with --match <re>, --kind <kinds>, or --exported)`;
}

function formatOutlineOmittedSymbolsFooter(omittedCount: number): string {
  return `... (+${omittedCount} more symbols omitted by --budget) [filter with --match <re> or target a subdirectory]`;
}

function measureOutlineText(text: string, byteAware: boolean): number {
  return byteAware ? Buffer.byteLength(text, "utf8") : text.length;
}

function renderedOutlineSize(symbols: readonly OutlineSymbol[], byteAware: boolean): number {
  let size = 0;
  for (let i = 0; i < symbols.length; i++) {
    const rendered = renderOutlineSymbolLines(symbols[i], 1).join("\n");
    size += measureOutlineText(rendered, byteAware) + (i > 0 ? 1 : 0);
  }
  return size;
}

function estimateOutlineTokens(size: number): number {
  return size <= 0 ? 0 : Math.ceil(size / 4);
}

function countOutlineDocs(symbols: readonly OutlineSymbol[]): number {
  return symbols.reduce((sum, sym) => sum + Number(sym.doc !== undefined) + countOutlineDocs(sym.children ?? []), 0);
}

function hasAnyOutlineDoc(symbols: readonly OutlineSymbol[]): boolean {
  for (const sym of symbols) {
    if (sym.doc !== undefined) {
      return true;
    }
    if (sym.children !== undefined && hasAnyOutlineDoc(sym.children)) {
      return true;
    }
  }
  return false;
}

function hasCompactableOutlineContent(
  symbols: readonly OutlineSymbol[],
  depth: number,
  depthSpecified: boolean,
): boolean {
  if (hasAnyOutlineDoc(symbols)) {
    return true;
  }
  if (!depthSpecified && depth > 1) {
    return symbols.some((sym) => sym.children !== undefined && sym.children.length > 0);
  }
  return false;
}

function withoutOutlineDocs(symbols: readonly OutlineSymbol[]): OutlineSymbol[] {
  return symbols.map((sym) => {
    const next: OutlineSymbol = { ...sym };
    delete next.doc;
    if (sym.children !== undefined) {
      next.children = withoutOutlineDocs(sym.children);
    }
    return next;
  });
}

function countOutlineNodes(symbols: readonly OutlineSymbol[]): number {
  let total = 0;
  for (const sym of symbols) {
    total += 1;
    if (sym.children !== undefined && sym.children.length > 0) {
      total += countOutlineNodes(sym.children);
    }
  }
  return total;
}

function collapseOutlineDepth2(symbols: readonly OutlineSymbol[]): {
  symbols: OutlineSymbol[];
  collapsedChildren: number;
} {
  let collapsedChildren = 0;
  const out = symbols.map((sym) => {
    const next: OutlineSymbol = { ...sym };
    if (next.children !== undefined && next.children.length > 0) {
      const count = countOutlineNodes(next.children);
      collapsedChildren += count;
      delete next.children;
      next.childCount = count;
    } else {
      delete next.children;
      delete next.childCount;
    }
    return next;
  });
  return { symbols: out, collapsedChildren };
}

function truncateOutlineTopLevel(
  symbols: readonly OutlineSymbol[],
  budgetTokens: number,
  byteAware: boolean,
): { symbols: OutlineSymbol[]; truncated: boolean; omittedCount: number } {
  if (budgetTokens <= 0) {
    return {
      symbols: [],
      truncated: symbols.length > 0,
      omittedCount: symbols.length,
    };
  }
  const kept: OutlineSymbol[] = [];
  let usedSize = 0;
  for (const sym of symbols) {
    const rendered = renderOutlineSymbolLines(sym, 1).join("\n");
    const nextSize = usedSize + measureOutlineText(rendered, byteAware) + (kept.length > 0 ? 1 : 0);
    if (Math.ceil(nextSize / 4) > budgetTokens) {
      break;
    }
    kept.push(sym);
    usedSize = nextSize;
  }
  if (kept.length < symbols.length) {
    return {
      symbols: kept,
      truncated: true,
      omittedCount: symbols.length - kept.length,
    };
  }
  return { symbols: [...symbols], truncated: false, omittedCount: 0 };
}

export interface OutlineBudgetOptions {
  budget: number;
  budgetSpecified: boolean;
  depth: number;
  depthSpecified: boolean;
  /** When false, `budget === 0` means zero tokens left (truncate all symbols)
   *  rather than unlimited output; used by multi-file batch budget allocation. */
  zeroMeansUnlimited?: boolean;
  /** Override reported `compaction.budgetTokens` (defaults to `budget`). */
  reportBudgetTokens?: number;
  /** When true, explicit `--budget` truncation measures UTF-8 bytes rather
   *  than UTF-16 code units so batch byte allocation stays unit-consistent. */
  byteAware?: boolean;
  /** When true (`--match` or `--kind` active), forbids Tier 2 depth-collapse so
   *  matching nested children are never hidden behind a `(N members)` count. */
  filterActive?: boolean;
}

export interface OutlineBudgetOutcome {
  symbols: OutlineSymbol[];
  truncated: boolean;
  omittedCount: number;
  compaction?: OutlineCompaction;
}

/** Recursively trim an oversized filtered container (`depth = 1, 2, 3, ...`) so
 *  the enclosing container chain plus leading matching descendants fit within
 *  `maxSize`, never returning an empty wrapper-only container. */
function trimFilteredOutlineContainer(
  sym: OutlineSymbol,
  indentLevel: number,
  maxSize: number,
  byteAware: boolean,
): { symbol: OutlineSymbol; usedSize: number; omittedCount: number } | undefined {
  if (sym.children === undefined || sym.children.length === 0 || maxSize <= 0) {
    return undefined;
  }
  const headerOnly: OutlineSymbol = { ...sym };
  delete headerOnly.children;
  const headerSize = measureOutlineText(renderOutlineSymbolLines(headerOnly, indentLevel).join("\n"), byteAware);
  if (headerSize >= maxSize) {
    return undefined;
  }

  const keptChildren: OutlineSymbol[] = [];
  let usedSize = headerSize;
  let omittedCount = 0;

  for (let i = 0; i < sym.children.length; i++) {
    const child = sym.children[i];
    const childText = renderOutlineSymbolLines(child, indentLevel + 1).join("\n");
    const childSize = measureOutlineText(childText, byteAware);
    if (usedSize + 1 + childSize <= maxSize) {
      keptChildren.push(child);
      usedSize += 1 + childSize;
      continue;
    }

    if (child.children !== undefined && child.children.length > 0) {
      const childBudget = maxSize - usedSize - 1;
      const trimmedChild = trimFilteredOutlineContainer(child, indentLevel + 1, childBudget, byteAware);
      if (trimmedChild !== undefined) {
        keptChildren.push(trimmedChild.symbol);
        usedSize += 1 + trimmedChild.usedSize;
        omittedCount += trimmedChild.omittedCount + (sym.children.length - (i + 1));
        break;
      }
    }

    omittedCount += sym.children.length - i;
    break;
  }

  if (keptChildren.length === 0) {
    return undefined;
  }

  return {
    symbol: { ...sym, children: keptChildren },
    usedSize,
    omittedCount,
  };
}

/** When a filtered outline stopped before an oversized container, fit its
 *  leading matching descendants into the remaining budget instead of dropping
 *  the entire container whole after any preceding small top-level symbols. */
function tryTrimNextFilteredContainer(
  sourceList: readonly OutlineSymbol[],
  trunc: { symbols: OutlineSymbol[]; truncated: boolean; omittedCount: number },
  budget: number,
  byteAware: boolean,
): { symbols: OutlineSymbol[]; truncated: boolean; omittedCount: number } {
  if (!trunc.truncated || trunc.symbols.length >= sourceList.length || budget <= 0) {
    return trunc;
  }
  const nextIdx = trunc.symbols.length;
  const usedSize = nextIdx > 0 ? renderedOutlineSize(trunc.symbols, byteAware) : 0;
  const remainingSize = budget * 4 - usedSize - (nextIdx > 0 ? 1 : 0);
  if (remainingSize <= 0) {
    return trunc;
  }
  const trimmed = trimFilteredOutlineContainer(sourceList[nextIdx], 1, remainingSize, byteAware);
  if (trimmed === undefined) {
    return trunc;
  }
  return {
    symbols: [...trunc.symbols, trimmed.symbol],
    truncated: true,
    omittedCount: trimmed.omittedCount + (sourceList.length - (nextIdx + 1)),
  };
}

/** Apply budget sizing and deterministic progressive compaction tiers to an
 *  outline's top-level symbol list. Explicit `--budget` preserves strict whole-
 *  symbol truncation with zero mutation on unfiltered outlines (and recursively
 *  trims oversized filtered containers so leading matches survive); default
 *  budget compacts progressively (docs-omitted -> depth-collapsed ->
 *  truncated), then spends the spare bytes on whole docs. */
export function applyOutlineBudget(
  allTopLevel: readonly OutlineSymbol[],
  opts: OutlineBudgetOptions,
): OutlineBudgetOutcome {
  const sized = sizeOutlineSymbols(allTopLevel, opts);
  const [filled] = fillOutlineDocs(
    [{ ...sized, original: allTopLevel }],
    opts.budget * 4 - renderedOutlineSize(sized.symbols, true),
  );
  return { truncated: sized.truncated, omittedCount: sized.omittedCount, ...filled };
}

export const CALLABLE_KINDS: ReadonlySet<OutlineSymbolKind> = new Set<OutlineSymbolKind>(["function", "method", "constructor"]);

interface DocFillTarget {
  /** A leading part of `original`, as every compaction tier leaves it. */
  symbols: readonly OutlineSymbol[];
  original: readonly OutlineSymbol[];
  compaction?: OutlineCompaction;
}

/** Put whole doc summaries back into outlines that dropped them, within
 *  `spareBytes`: functions before data, exported before private, then source
 *  order, files taking turns. Picking the right function to call is what a
 *  reader needs a summary for most.
 *  Runs only after every skeleton is placed, so docs never cost a symbol. */
function fillOutlineDocs(
  targets: readonly DocFillTarget[],
  spareBytes: number,
): Array<{ symbols: OutlineSymbol[]; compaction?: OutlineCompaction }> {
  const candidates: Array<{ sym: OutlineSymbol; doc: string; target: number; order: number }> = [];
  const totals = targets.map(() => 0);
  const shown = targets.map(() => 0);
  const copy = (
    symbols: readonly OutlineSymbol[],
    original: readonly OutlineSymbol[],
    target: number,
  ): OutlineSymbol[] =>
    symbols.map((sym, i) => {
      const next: OutlineSymbol = { ...sym };
      const doc = original[i].doc;
      if (doc !== undefined) {
        candidates.push({ sym: next, doc, target, order: totals[target] });
        totals[target] += 1;
      }
      if (sym.children !== undefined) {
        next.children = copy(sym.children, original[i].children ?? [], target);
      }
      return next;
    });
  const out = targets.map((t, target) => {
    const droppedDocs = t.compaction?.stage === "docs-omitted" || t.compaction?.stage === "depth-collapsed";
    return {
      symbols: droppedDocs ? copy(t.symbols, t.original, target) : [...t.symbols],
      ...(t.compaction !== undefined ? { compaction: t.compaction } : {}),
    };
  });
  candidates.sort(
    (a, b) =>
      Number(CALLABLE_KINDS.has(b.sym.kind)) - Number(CALLABLE_KINDS.has(a.sym.kind)) ||
      Number(b.sym.exported) - Number(a.sym.exported) ||
      a.order - b.order ||
      a.target - b.target,
  );
  let spare = spareBytes;
  for (const { sym, doc, target } of candidates) {
    const cost = Buffer.byteLength(outlineDocSuffix(doc), "utf8");
    if (cost <= spare) {
      sym.doc = doc;
      spare -= cost;
      shown[target] += 1;
    }
  }
  return out.map((o, i) => {
    if (o.compaction === undefined || totals[i] === 0) {
      return o;
    }
    return o.compaction.stage === "docs-omitted" && shown[i] === totals[i]
      ? { symbols: o.symbols }
      : { ...o, compaction: { ...o.compaction, docsShown: shown[i], docsTotal: totals[i] } };
  });
}

function outlineDocSuffix(doc: string | undefined): string {
  return doc !== undefined ? `  // ${doc}` : "";
}

/** Most bytes a compaction footer can grow by once it reports partial docs. */
function partialDocsFooterGrowth(result: OutlineResult): number {
  const { compaction } = result;
  if (compaction === undefined) {
    return 0;
  }
  const widest = formatOutlineCompactionFooter({ ...compaction, docsShown: 1, docsTotal: countOutlineNodes(result.symbols) + 1 });
  return Math.max(0, Buffer.byteLength(widest, "utf8") - Buffer.byteLength(formatOutlineCompactionFooter(compaction), "utf8"));
}

/** Choose which symbols fit; the tiers that drop docs drop all of them. */
function sizeOutlineSymbols(
  allTopLevel: readonly OutlineSymbol[],
  opts: OutlineBudgetOptions,
): OutlineBudgetOutcome {
  const zeroMeansUnlimited = opts.zeroMeansUnlimited !== false;
  const budget = Number.isInteger(opts.budget) && opts.budget > 0 ? opts.budget : 0;
  if ((budget === 0 && zeroMeansUnlimited) || allTopLevel.length === 0) {
    return { symbols: [...allTopLevel], truncated: false, omittedCount: 0 };
  }

  if (opts.budgetSpecified) {
    const byteAware = opts.byteAware === true;
    let trunc = truncateOutlineTopLevel(allTopLevel, budget, byteAware);
    if (opts.filterActive === true) {
      trunc = tryTrimNextFilteredContainer(allTopLevel, trunc, budget, byteAware);
    }
    return trunc;
  }

  const reportBudgetTokens = opts.reportBudgetTokens ?? budget;
  if (budget > 0 && estimateOutlineTokens(renderedOutlineSize(allTopLevel, true)) <= budget) {
    return { symbols: [...allTopLevel], truncated: false, omittedCount: 0 };
  }

  // Tier 1: set the docs aside; `fillOutlineDocs` puts back what fits.
  const bare = withoutOutlineDocs(allTopLevel);
  if (budget > 0 && hasAnyOutlineDoc(allTopLevel) && estimateOutlineTokens(renderedOutlineSize(bare, true)) <= budget) {
    return {
      symbols: bare,
      truncated: false,
      omittedCount: 0,
      compaction: { stage: "docs-omitted", budgetTokens: reportBudgetTokens },
    };
  }

  // Tier 2: collapse depth-2 children only when `--depth` was not explicitly
  // passed and no `--match`/`--kind` filter is active (collapsing a filtered
  // container would hide the exact nested matches the caller searched for).
  let tier3Input = bare;
  if (!opts.depthSpecified && opts.depth > 1 && opts.filterActive !== true) {
    const collapsed = collapseOutlineDepth2(bare);
    if (collapsed.collapsedChildren > 0) {
      tier3Input = collapsed.symbols;
      if (budget > 0 && estimateOutlineTokens(renderedOutlineSize(collapsed.symbols, true)) <= budget) {
        return {
          symbols: collapsed.symbols,
          truncated: false,
          omittedCount: 0,
          compaction: {
            stage: "depth-collapsed",
            budgetTokens: reportBudgetTokens,
            collapsedChildren: collapsed.collapsedChildren,
          },
        };
      }
    }
  }

  // Tier 3: drop trailing top-level symbols whole, then derive compaction
  // strictly from the retained prefix so dropped containers/docs are never
  // falsely claimed as compacted. When a filter matched many children inside a
  // single oversized container, trim trailing children inside that container so
  // the caller still sees the leading matches instead of 0 symbols.
  let trunc = truncateOutlineTopLevel(tier3Input, budget, true);
  if (opts.filterActive === true) {
    trunc = tryTrimNextFilteredContainer(tier3Input, trunc, budget, true);
  }
  let finalCompaction: OutlineCompaction | undefined;
  if (trunc.symbols.length > 0) {
    const retainedCollapsed = trunc.symbols.reduce((sum, sym) => sum + (sym.childCount ?? 0), 0);
    if (retainedCollapsed > 0) {
      finalCompaction = {
        stage: "depth-collapsed",
        budgetTokens: reportBudgetTokens,
        collapsedChildren: retainedCollapsed,
      };
    } else if (hasAnyOutlineDoc(allTopLevel.slice(0, trunc.symbols.length))) {
      finalCompaction = {
        stage: "docs-omitted",
        budgetTokens: reportBudgetTokens,
      };
    }
  }
  return {
    symbols: trunc.symbols,
    truncated: trunc.truncated,
    omittedCount: trunc.omittedCount,
    ...(finalCompaction !== undefined ? { compaction: finalCompaction } : {}),
  };
}

function zeroMatchLine(match: string | undefined, kinds: readonly OutlineSymbolKind[] | undefined): string | undefined {
  if (match !== undefined && match.length > 0) {
    return `  (0 symbols matching /${match}/i)`;
  }
  return kinds !== undefined && kinds.length > 0 ? `  (0 symbols matching --kind ${kinds.join(",")})` : undefined;
}

function renderedOutlineResultBytes(result: OutlineResult, headerText: string): number {
  let bytes = Buffer.byteLength(headerText, "utf8");
  const symBytes = renderedOutlineSize(result.symbols, true);
  if (symBytes > 0) {
    bytes += 1 + symBytes;
  } else if (!result.truncated && (result.match !== undefined || result.kinds !== undefined)) {
    bytes += 1 + Buffer.byteLength(zeroMatchLine(result.match, result.kinds) ?? "", "utf8");
  } else if (!result.truncated && result.inactiveCfgHint === true) {
    bytes += 1 + Buffer.byteLength("  (0 active symbols; file contains inactive #[cfg(...)] items)", "utf8");
  }
  if (result.compaction !== undefined) {
    bytes += 1 + Buffer.byteLength(formatOutlineCompactionFooter(result.compaction), "utf8");
  }
  if (result.truncated && result.omittedCount > 0) {
    bytes += 1 + Buffer.byteLength(formatOutlineOmittedSymbolsFooter(result.omittedCount), "utf8");
  }
  return bytes;
}

/** Enforce a shared token budget across a multi-file `c80 outline` batch via
 *  water-filling: small files consume only what they need untouched, remaining
 *  budget rolls forward to larger files, and each oversized file compacts via
 *  the exact single-file tiers. */
export function allocateBatchOutlineBudgets(params: {
  results: readonly OutlineResult[];
  headerTexts: readonly string[];
  budget: number;
  budgetSpecified: boolean;
  depth: number;
  depthSpecified: boolean;
  totalBatchItems: number;
  extraOverheadBytes?: number;
}): OutlineResult[] {
  const { headerTexts, budget, budgetSpecified, depth, depthSpecified, totalBatchItems } = params;
  if (params.results.length === 0 || !Number.isInteger(budget) || budget <= 0) {
    return [...params.results];
  }

  const sepBytes = Math.max(0, totalBatchItems - 1) * 5; // "\n---\n"
  const baseOverheadBytes = sepBytes + Math.max(0, params.extraOverheadBytes ?? 0);
  const headerBytes = headerTexts.map((h) => Buffer.byteLength(h, "utf8"));
  const bytesOf = (files: readonly OutlineResult[]): number[] =>
    files.map((res, i) => renderedOutlineResultBytes(res, headerTexts[i] ?? ""));
  const sum = (sizes: readonly number[]): number => sizes.reduce((a, b) => a + b, 0);
  if (estimateOutlineTokens(baseOverheadBytes + sum(bytesOf(params.results))) <= budget) {
    return [...params.results];
  }

  // Under a default budget every file's symbols are placed without docs first.
  const docsOmitted: OutlineCompaction = { stage: "docs-omitted", budgetTokens: budget };
  const results = budgetSpecified
    ? params.results
    : params.results.map((res) => ({ ...res, symbols: withoutOutlineDocs(res.symbols) }));
  const fullFileBytes = bytesOf(results);

  const totalBudgetBytes = budget * 4;
  // Reserve every file's irreducible floor (header + 0-symbol truncation footer,
  // capped by its full untouched size) so settling short-path files never starves
  // long-path files' mandatory headers past the shared batch ceiling.
  const minFileBytes = results.map((res, i) => {
    if (res.symbols.length === 0) {
      return fullFileBytes[i];
    }
    const zeroSymBytes =
      (headerBytes[i] ?? 0) +
      1 +
      Buffer.byteLength(formatOutlineOmittedSymbolsFooter(res.symbols.length), "utf8");
    return Math.min(fullFileBytes[i], zeroSymBytes);
  });
  const extraDemand = results.map((_, i) => Math.max(0, fullFileBytes[i] - minFileBytes[i]));
  let remainingBytes = totalBudgetBytes - baseOverheadBytes;
  let remainingFloorBytes = minFileBytes.reduce((a, b) => a + b, 0);
  let unsettled = results.map((_, i) => i);
  const output: OutlineResult[] = [...results];

  // Water-filling: settle files whose extra demand above their mandatory floor
  // fits inside their fair share of the batch surplus, rolling leftover budget forward.
  while (unsettled.length > 0) {
    const fairExtra = Math.floor(Math.max(0, remainingBytes - remainingFloorBytes) / unsettled.length);
    const settled = unsettled.filter((i) => extraDemand[i] <= fairExtra);
    if (settled.length === 0) {
      break;
    }
    for (const i of settled) {
      remainingBytes -= fullFileBytes[i];
      remainingFloorBytes -= minFileBytes[i];
    }
    unsettled = unsettled.filter((i) => extraDemand[i] > fairExtra);
  }

  // Compact remaining oversized files smallest-extra-demand-first so files that
  // easily fit under docs-omitted roll surplus forward to the largest files.
  const orderedUnsettled = [...unsettled].sort(
    (a, b) => extraDemand[a] - extraDemand[b] || fullFileBytes[a] - fullFileBytes[b] || a - b,
  );
  for (let idx = 0; idx < orderedUnsettled.length; idx++) {
    const fileIdx = orderedUnsettled[idx];
    const filesLeft = orderedUnsettled.length - idx;
    const shareBytes =
      minFileBytes[fileIdx] + Math.floor(Math.max(0, remainingBytes - remainingFloorBytes) / filesLeft);
    const full = results[fileIdx];
    const header = headerTexts[fileIdx] ?? "";
    const hdrBytes = headerBytes[fileIdx] ?? 0;

    let chosen: OutlineResult | undefined;
    if (fullFileBytes[fileIdx] <= shareBytes) {
      chosen = full;
    }

    const canCompact = !budgetSpecified && hasCompactableOutlineContent(params.results[fileIdx].symbols, depth, depthSpecified);
    const compactReserve = canCompact
      ? Buffer.byteLength(
          formatOutlineCompactionFooter({
            stage: "depth-collapsed",
            budgetTokens: budget,
            collapsedChildren: Math.max(9999, countOutlineNodes(full.symbols)),
          }),
          "utf8",
        ) + 1
      : 0;
    const truncReserve =
      Buffer.byteLength(formatOutlineOmittedSymbolsFooter(full.symbols.length), "utf8") + 1;

    // Try without truncation-footer reservation first; if compaction fits
    // untruncated within shareBytes, keep that cleaner budget.
    if (chosen === undefined) {
      const symBudgetNoTrunc = Math.floor(Math.max(0, shareBytes - hdrBytes - 1 - compactReserve) / 4);
      if (symBudgetNoTrunc > 0) {
        const attempt = sizeOutlineSymbols(full.symbols, {
          budget: symBudgetNoTrunc,
          budgetSpecified,
          depth,
          depthSpecified,
          zeroMeansUnlimited: false,
          byteAware: true,
          reportBudgetTokens: budget,
          filterActive: full.match !== undefined || full.kinds !== undefined,
        });
        const candidate: OutlineResult = {
          file: full.file,
          languageId: full.languageId,
          totalLines: full.totalLines,
          symbols: attempt.symbols,
          truncated: attempt.truncated,
          omittedCount: attempt.omittedCount,
          ...(attempt.compaction !== undefined ? { compaction: attempt.compaction } : {}),
          ...(full.match !== undefined ? { match: full.match } : {}),
          ...(full.kinds !== undefined ? { kinds: full.kinds } : {}),
        };
        if (!attempt.truncated && renderedOutlineResultBytes(candidate, header) <= shareBytes) {
          chosen = candidate;
        }
      }
    }

    if (chosen === undefined) {
      const symBudgetWithTrunc = Math.floor(
        Math.max(0, shareBytes - hdrBytes - 1 - compactReserve - truncReserve) / 4,
      );
      const attempt = sizeOutlineSymbols(full.symbols, {
        budget: symBudgetWithTrunc,
        budgetSpecified,
        depth,
        depthSpecified,
        zeroMeansUnlimited: false,
        byteAware: true,
        reportBudgetTokens: budget,
        filterActive: full.match !== undefined || full.kinds !== undefined,
      });
      chosen = {
        file: full.file,
        languageId: full.languageId,
        totalLines: full.totalLines,
        symbols: attempt.symbols,
        truncated: attempt.truncated,
        omittedCount: attempt.omittedCount,
        ...(attempt.compaction !== undefined ? { compaction: attempt.compaction } : {}),
        ...(full.match !== undefined ? { match: full.match } : {}),
        ...(full.kinds !== undefined ? { kinds: full.kinds } : {}),
      };
      // If truncation dropped every compactable symbol so no compaction footer
      // will emit, reclaim the unused reserve when it stays within shareBytes.
      if (compactReserve > 0 && attempt.compaction === undefined) {
        const symBudgetNoCompact = Math.floor(Math.max(0, shareBytes - hdrBytes - 1 - truncReserve) / 4);
        if (symBudgetNoCompact > symBudgetWithTrunc) {
          const attempt2 = sizeOutlineSymbols(full.symbols, {
            budget: symBudgetNoCompact,
            budgetSpecified,
            depth,
            depthSpecified,
            zeroMeansUnlimited: false,
            byteAware: true,
            reportBudgetTokens: budget,
            filterActive: full.match !== undefined || full.kinds !== undefined,
          });
          const cand2: OutlineResult = {
            file: full.file,
            languageId: full.languageId,
            totalLines: full.totalLines,
            symbols: attempt2.symbols,
            truncated: attempt2.truncated,
            omittedCount: attempt2.omittedCount,
            ...(attempt2.compaction !== undefined ? { compaction: attempt2.compaction } : {}),
            ...(full.match !== undefined ? { match: full.match } : {}),
            ...(full.kinds !== undefined ? { kinds: full.kinds } : {}),
          };
          if (attempt2.compaction === undefined && renderedOutlineResultBytes(cand2, header) <= shareBytes) {
            chosen = cand2;
          }
        }
      }
    }

    output[fileIdx] = chosen;
    const actualBytes = renderedOutlineResultBytes(chosen, header);
    remainingBytes -= actualBytes;
    remainingFloorBytes -= minFileBytes[fileIdx];
  }

  if (budgetSpecified) {
    return output;
  }
  // Symbols come first, then the notice that docs were left out, then docs.
  let spareBytes = totalBudgetBytes - baseOverheadBytes - sum(bytesOf(output));
  const placed = output.map((res, i) => {
    if (res.compaction !== undefined || !hasAnyOutlineDoc(params.results[i].symbols.slice(0, res.symbols.length))) {
      return res;
    }
    const noticed: OutlineResult = { ...res, compaction: docsOmitted };
    const cost = 1 + Buffer.byteLength(formatOutlineCompactionFooter(docsOmitted), "utf8");
    if (cost > spareBytes) {
      return res;
    }
    spareBytes -= cost;
    return noticed;
  });
  spareBytes -= sum(placed.map(partialDocsFooterGrowth));
  const filled = fillOutlineDocs(
    placed.map((res, i) => ({ ...res, original: params.results[i].symbols })),
    spareBytes,
  );
  return output.map((res, i) => ({ ...res, ...filled[i] }));
}

function buildOutlineLineStarts(lines: readonly string[]): number[] {
  const starts = new Array<number>(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = offset;
    offset += lines[i].length + 1;
  }
  return starts;
}

function outlineLineIndexAt(lineStarts: readonly number[], offset: number): number {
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

function skipOutlineTrivia(text: string, start: number, nestedBlock: boolean): number {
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
      i = skipBlockComment(text, i, nestedBlock) + 1;
      continue;
    }
    break;
  }
  return i;
}

function skipOutlineSameLineHorizTrivia(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close < 0 || text.slice(i + 2, close).includes("\n")) {
        break;
      }
      i = close + 2;
      continue;
    }
    break;
  }
  return i;
}

function skipRustDelimitedOutline(text: string, openIdx: number, openCh: string, closeCh: string): number {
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
      i = skipBlockComment(text, i, true) + 1;
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawString(text, i);
      if (rawEnd >= 0) {
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      i = skipQuotedString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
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
  return depth === 0 ? i : -1;
}

function skipRustAttrOutline(text: string, hashIdx: number): number {
  if (text[hashIdx] !== "#") {
    return -1;
  }
  let i = skipOutlineTrivia(text, hashIdx + 1, true);
  if (text[i] === "!") {
    i = skipOutlineTrivia(text, i + 1, true);
  }
  if (text[i] !== "[") {
    return -1;
  }
  return skipRustDelimitedOutline(text, i, "[", "]");
}

function scanRustReexportSemi(text: string, start: number): number {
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
      i = skipBlockComment(text, i, true) + 1;
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawString(text, i);
      if (rawEnd >= 0) {
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      i = skipQuotedString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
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

function compactReexportSignature(raw: string, languageId: string): string {
  const scrubbed = scrubHeaderPrefixComments(raw, languageId);
  const collapsed = scrubbed
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",")
    .replace(/,\s*\}/g, " }")
    .replace(/\s+;/g, ";")
    .trim();
  if (languageId === "rust") {
    return collapsed
      .replace(/\s*::\s*/g, "::")
      .replace(/\{\s+/g, "{ ")
      .replace(/\s+\}/g, " }")
      .replace(/\{\s*\}/g, "{}");
  }
  return collapsed.replace(/\{\s+/g, "{ ").replace(/\s+\}/g, " }").replace(/\{\s*\}/g, "{}");
}

function clampReexportName(name: string): string {
  const cleaned = name.trim();
  if (cleaned.length <= 120) {
    return cleaned;
  }
  return `${sliceUtf16Safe(cleaned, 117).trimEnd()}...`;
}

function deriveRustReexportName(signature: string): string {
  const expr = signature
    .replace(/^pub(?:\s*\([^)]*\))?\s+use\s+/, "")
    .replace(/;\s*$/, "")
    .trim();
  if (expr.length === 0) {
    return signature;
  }
  if (expr.includes("{")) {
    return clampReexportName(expr);
  }
  const aliasMatch = /\bas\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(expr);
  if (aliasMatch !== null) {
    return aliasMatch[1];
  }
  if (expr.endsWith("::*") || expr === "*") {
    return clampReexportName(expr);
  }
  const segs = expr.split("::").filter((s) => s.length > 0);
  return clampReexportName(segs[segs.length - 1] ?? expr);
}

function deriveTsReexportName(signature: string): string {
  const starAs = /^export\s+(?:type\s+)?\*\s+as\s+([^\s]+)\s+from\b/.exec(signature);
  if (starAs !== null) {
    return clampReexportName(starAs[1]);
  }
  const starFrom = /^export\s+(?:type\s+)?\*\s+from\s+((?:"[^"]*"|'[^']*'))/.exec(signature);
  if (starFrom !== null) {
    return clampReexportName(`* from ${starFrom[1]}`);
  }
  const braceMatch = /^export\s+(?:type\s+)?(\{[^}]*\})\s+from\b/.exec(signature);
  if (braceMatch !== null) {
    return clampReexportName(braceMatch[1]);
  }
  return clampReexportName(signature);
}

function extractRustPublicReexports(lines: readonly string[]): BuiltOutlineNode[] {
  if (lines.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  const lineStarts = buildOutlineLineStarts(lines);
  const out: BuiltOutlineNode[] = [];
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
      i = skipBlockComment(text, i, true) + 1;
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawString(text, i);
      if (rawEnd >= 0) {
        if (braceDepth === 0) {
          atItemStart = false;
        }
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      if (braceDepth === 0) {
        atItemStart = false;
      }
      i = skipQuotedString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        if (braceDepth === 0) {
          atItemStart = false;
        }
        i += m[0].length;
        continue;
      }
    }
    if (ch === "#") {
      const attrEnd = skipRustAttrOutline(text, i);
      if (attrEnd > i) {
        i = attrEnd;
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
      if (braceDepth === 0) {
        atItemStart = true;
      }
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (braceDepth === 0) {
        atItemStart = true;
      }
      i += 1;
      continue;
    }
    const wordTok = readWord(text, i, false);
    if (wordTok !== undefined) {
      if (braceDepth === 0 && atItemStart && wordTok.word === "pub") {
        let cur = skipOutlineTrivia(text, wordTok.end, true);
        if (text[cur] === "(") {
          const visEnd = skipRustDelimitedOutline(text, cur, "(", ")");
          if (visEnd < 0) {
            atItemStart = false;
            i = wordTok.end;
            continue;
          }
          cur = skipOutlineTrivia(text, visEnd, true);
        }
        const nextTok = readWord(text, cur, false);
        if (nextTok !== undefined && nextTok.word === "use") {
          const semi = scanRustReexportSemi(text, nextTok.end);
          if (semi >= 0) {
            const startLine0 = outlineLineIndexAt(lineStarts, i);
            const endLine0 = outlineLineIndexAt(lineStarts, semi);
            const signature = compactReexportSignature(text.slice(i, semi + 1), "rust");
            const name = deriveRustReexportName(signature);
            const doc = extractAttachedDocSummary(lines, startLine0, endLine0, "rust");
            out.push({
              sym: {
                name,
                qualifiedName: name,
                kind: "reexport",
                signature,
                startLine: startLine0 + 1,
                endLine: endLine0 + 1,
                defLine: startLine0 + 1,
                exported: true,
                ...(doc !== undefined ? { doc } : {}),
              },
              rawName: name,
              startChar: i - lineStarts[startLine0],
              children: [],
            });
            i = semi + 1;
            atItemStart = true;
            continue;
          }
        }
      }
      if (braceDepth === 0) {
        atItemStart = false;
      }
      i = wordTok.end;
      continue;
    }
    if (braceDepth === 0) {
      atItemStart = false;
    }
    i += 1;
  }

  return out;
}

function skipTsDelimitedOutline(text: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 1;
  let i = openIdx + 1;
  const lex = createTsRegexLexState();
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      if (ch === "\n" || ch === "\r") {
        lex.sawNewline = true;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      lex.sawNewline = true;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = skipBlockComment(text, i, false) + 1;
      if (hasLineBreakBetween(text, i, end)) {
        lex.sawNewline = true;
      }
      i = end;
      continue;
    }
    if (ch === "/" && lex.allowRegex) {
      const regexEnd = skipTsRegexLiteral(text, i);
      if (regexEnd > i) {
        tsLexOnValueEnd(lex);
        i = regexEnd;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(text, i);
      tsLexOnValueEnd(lex);
      continue;
    }
    if (ch === "`") {
      i = skipTsTemplate(text, i);
      tsLexOnValueEnd(lex);
      continue;
    }
    if (ch === openCh) {
      depth += 1;
      if (openCh === "(") {
        tsLexOnOpenParen(lex);
      } else {
        tsLexOnRegexPrefixPunct(lex);
      }
      i += 1;
      continue;
    }
    if (ch === closeCh) {
      depth -= 1;
      if (closeCh === ")") {
        tsLexOnCloseParen(lex);
      } else if (closeCh === "]") {
        tsLexOnValueEnd(lex);
      } else {
        tsLexOnRegexPrefixPunct(lex);
      }
      i += 1;
      continue;
    }
    const wordTok = readWord(text, i, true);
    if (wordTok !== undefined) {
      tsLexOnIdent(lex, wordTok.word);
      i = wordTok.end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9A-Za-z_]/.test(text[j])) {
        j += 1;
      }
      tsLexOnValueEnd(lex);
      i = j;
      continue;
    }
    if ((ch === "+" && text[i + 1] === "+") || (ch === "-" && text[i + 1] === "-")) {
      tsLexOnIncDec(lex);
      i += 2;
      continue;
    }
    tsLexOnPunct(lex, ch, text[i + 1] ?? "");
    i += 1;
  }
  return depth === 0 ? i : -1;
}

function consumeTsReexportTail(text: string, afterSpecifier: number): { endPos: number; nextPos: number } {
  let endPos = afterSpecifier - 1;
  let pos = afterSpecifier;
  const peek = skipOutlineTrivia(text, pos, false);
  const attrTok = readWord(text, peek, true);
  if (attrTok !== undefined && (attrTok.word === "with" || attrTok.word === "assert")) {
    const bracePos = skipOutlineTrivia(text, attrTok.end, false);
    if (text[bracePos] === "{") {
      const closed = skipTsDelimitedOutline(text, bracePos, "{", "}");
      if (closed > bracePos) {
        endPos = closed - 1;
        pos = closed;
      }
    }
  }
  const semiCheck = skipOutlineSameLineHorizTrivia(text, pos);
  if (text[semiCheck] === ";") {
    endPos = semiCheck;
    pos = semiCheck + 1;
  }
  return { endPos, nextPos: pos };
}

function extractTsPublicReexports(lines: readonly string[], languageId: string): BuiltOutlineNode[] {
  if (lines.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  const lineStarts = buildOutlineLineStarts(lines);
  const out: BuiltOutlineNode[] = [];
  let braceDepth = 0;
  const lex = createTsRegexLexState();
  let i = 0;
  if (text.startsWith("#!")) {
    const nl = text.indexOf("\n");
    i = nl < 0 ? text.length : nl + 1;
  }

  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      if (ch === "\n" || ch === "\r") {
        lex.sawNewline = true;
      }
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      lex.sawNewline = true;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = skipBlockComment(text, i, false) + 1;
      if (hasLineBreakBetween(text, i, end)) {
        lex.sawNewline = true;
      }
      i = end;
      continue;
    }
    if (ch === "/" && lex.allowRegex) {
      const regexEnd = skipTsRegexLiteral(text, i);
      if (regexEnd > i) {
        tsLexOnValueEnd(lex);
        i = regexEnd;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(text, i);
      tsLexOnValueEnd(lex);
      continue;
    }
    if (ch === "`") {
      i = skipTsTemplate(text, i);
      tsLexOnValueEnd(lex);
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      tsLexOnRegexPrefixPunct(lex);
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      tsLexOnRegexPrefixPunct(lex);
      i += 1;
      continue;
    }
    const wordTok = readWord(text, i, true);
    if (wordTok !== undefined) {
      if (braceDepth === 0 && wordTok.word === "export" && !lex.prevWasDot) {
        let cur = skipOutlineTrivia(text, wordTok.end, false);
        const maybeType = readWord(text, cur, true);
        if (maybeType !== undefined && maybeType.word === "type") {
          const afterType = skipOutlineTrivia(text, maybeType.end, false);
          if (text[afterType] === "{" || text[afterType] === "*") {
            cur = afterType;
          }
        }
        let fromPos = -1;
        if (text[cur] === "*") {
          cur = skipOutlineTrivia(text, cur + 1, false);
          const maybeAs = readWord(text, cur, true);
          if (maybeAs !== undefined && maybeAs.word === "as") {
            cur = skipOutlineTrivia(text, maybeAs.end, false);
            if (text[cur] === '"' || text[cur] === "'") {
              cur = skipQuotedString(text, cur);
            } else {
              const nsTok = readWord(text, cur, true);
              if (nsTok !== undefined) {
                cur = nsTok.end;
              }
            }
            cur = skipOutlineTrivia(text, cur, false);
          }
          const fromTok = readWord(text, cur, true);
          if (fromTok !== undefined && fromTok.word === "from") {
            fromPos = fromTok.end;
          }
        } else if (text[cur] === "{") {
          const closeEnd = skipTsDelimitedOutline(text, cur, "{", "}");
          if (closeEnd > cur) {
            const afterClose = skipOutlineTrivia(text, closeEnd, false);
            const fromTok = readWord(text, afterClose, true);
            if (fromTok !== undefined && fromTok.word === "from") {
              fromPos = fromTok.end;
            } else {
              // Local `export { A, B };` without `from` is handled by
              // `extractTsExplicitExports`; skip past `{ ... }`.
              i = closeEnd;
              tsLexOnRegexPrefixPunct(lex);
              continue;
            }
          }
        }
        if (fromPos >= 0) {
          const specPos = skipOutlineTrivia(text, fromPos, false);
          if (text[specPos] === '"' || text[specPos] === "'") {
            const strEnd = skipQuotedString(text, specPos);
            const { endPos, nextPos } = consumeTsReexportTail(text, strEnd);
            const startLine0 = outlineLineIndexAt(lineStarts, i);
            const endLine0 = outlineLineIndexAt(lineStarts, endPos);
            const signature = compactReexportSignature(text.slice(i, endPos + 1), languageId);
            const name = deriveTsReexportName(signature);
            const doc = extractAttachedDocSummary(lines, startLine0, endLine0, languageId);
            out.push({
              sym: {
                name,
                qualifiedName: name,
                kind: "reexport",
                signature,
                startLine: startLine0 + 1,
                endLine: endLine0 + 1,
                defLine: startLine0 + 1,
                exported: true,
                ...(doc !== undefined ? { doc } : {}),
              },
              rawName: name,
              startChar: i - lineStarts[startLine0],
              children: [],
            });
            i = nextPos;
            tsLexOnRegexPrefixPunct(lex);
            continue;
          }
        }
      }
      tsLexOnIdent(lex, wordTok.word);
      i = wordTok.end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[0-9A-Za-z_]/.test(text[j])) {
        j += 1;
      }
      tsLexOnValueEnd(lex);
      i = j;
      continue;
    }
    if ((ch === "+" && text[i + 1] === "+") || (ch === "-" && text[i + 1] === "-")) {
      tsLexOnIncDec(lex);
      i += 2;
      continue;
    }
    tsLexOnPunct(lex, ch, text[i + 1] ?? "");
    i += 1;
  }

  return out;
}

/** Extract top-level public re-export statements for Rust (`pub [(*)] use ...;`)
 *  and TypeScript/JavaScript (`export [type] { ... } from "..."`,
 *  `export [type] * [as ns] from "..."`) while keeping private `use` and plain
 *  `import` statements filtered out. */
export function extractPublicReexports(lines: readonly string[], languageId: string): OutlineSymbol[] {
  if (languageId === "rust") {
    return extractRustPublicReexports(lines).map((n) => n.sym);
  }
  if (isTsLike(languageId)) {
    return extractTsPublicReexports(lines, languageId).map((n) => n.sym);
  }
  return [];
}

function extractPublicReexportNodes(lines: readonly string[], languageId: string): BuiltOutlineNode[] {
  if (languageId === "rust") {
    return extractRustPublicReexports(lines);
  }
  if (isTsLike(languageId)) {
    return extractTsPublicReexports(lines, languageId);
  }
  return [];
}

function pruneToDepth(node: BuiltOutlineNode, currentDepth: number, maxDepth: number): OutlineSymbol {
  const base: OutlineSymbol = { ...node.sym };
  delete base.children;
  if (currentDepth < maxDepth && node.children.length > 0) {
    base.children = node.children.map((child) => pruneToDepth(child, currentDepth + 1, maxDepth));
  }
  return base;
}

function markTests(symbols: readonly OutlineSymbol[], isTestLine: (line0: number) => boolean): void {
  for (const symbol of symbols) {
    if (isTestLine(symbol.defLine - 1)) {
      symbol.isTest = true;
    }
    markTests(symbol.children ?? [], isTestLine);
  }
}

function filterExportedNodes(nodes: readonly BuiltOutlineNode[]): BuiltOutlineNode[] {
  const out: BuiltOutlineNode[] = [];
  for (const node of nodes) {
    if (!node.sym.exported) {
      continue;
    }
    const keptChildren = filterExportedNodes(node.children);
    out.push({ ...node, children: keptChildren });
  }
  return out;
}

/** Execute `c80 outline` against a ready extractor. Callers in `c80d` must
 *  perform `ensureOpen` (under `withWrite`) and `disk.sync` before entering
 *  `pool.withRead` and hold `withRead` across this entire call. */
export async function outlineWithExtractor(
  extractor: DocumentSymbolCapable,
  params: OutlineParams,
  kindScheme: KindScheme = "lsp",
): Promise<OutlineOutcomeData> {
  const canonFile = canonicalRoot(params.file);
  const uri = pathToFileURL(canonFile).href;

  let rawText: string;
  try {
    rawText = fs.readFileSync(canonFile, "utf8");
  } catch {
    return { status: "not-found", message: `file not found: ${params.file}` };
  }

  const hasBom = rawText.startsWith("\uFEFF");
  const adjustLine0Char = (line0: number, ch: number): number => (hasBom && line0 === 0 ? Math.max(0, ch - 1) : ch);
  const normalized = (hasBom ? rawText.slice(1) : rawText).replace(/\r\n/g, "\n");
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.length === 0
      ? []
      : normalized.split("\n");
  const totalLines = lines.length;

  let rawSymbols: unknown;
  try {
    rawSymbols = await extractor.documentSymbols(uri);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "not-found", message: `documentSymbols failed for ${params.file}: ${msg}` };
  }

  const rawTop = Array.isArray(rawSymbols) ? rawSymbols : [];
  const pyDunderAll = params.languageId === "python" ? extractPythonDunderAll(lines) : undefined;
  const tsExplicitExports = isTsLike(params.languageId) ? extractTsExplicitExports(lines) : undefined;
  const sep = params.languageId === "rust" ? "::" : ".";
  const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
  const lineComments = params.languageId === "python" ? ["#"] : [];
  /** `--comments` fields of a symbol whose source runs from `start` to `end`. */
  const commentFields = (
    kind: OutlineSymbolKind,
    docText: () => string | undefined,
    start: { line: number; character: number },
    end: { line: number; character: number },
  ): Pick<OutlineSymbol, "docText" | "bodyComments"> => {
    if (params.comments !== true) {
      return {};
    }
    const text = docText();
    let bodyComments: string[] = [];
    if (CALLABLE_KINDS.has(kind)) {
      const span = lines.slice(start.line, end.line + 1);
      if (end.line < lines.length) {
        span[span.length - 1] = span[span.length - 1]?.slice(0, end.character) ?? "";
      }
      span[0] = span[0]?.slice(start.character) ?? "";
      bodyComments = harvestBodyComments(
        bodyTextOfSpan(span.join("\n"), params.languageId),
        params.languageId,
        "",
      ).comments;
    }
    return { ...(text !== undefined ? { docText: text } : {}), ...(bodyComments.length > 0 ? { bodyComments } : {}) };
  };

  // Pre-scan Rust top-level declaration visibility so trait `impl` blocks can
  // recognize whether both the trait and target type are file-private.
  const rustTopExported = new Map<string, boolean>();
  if (params.languageId === "rust") {
    for (const rawItem of rawTop) {
      const node = parseRawSymbolNode(rawItem);
      if (node === undefined || /^(?:(?:default|unsafe)\s+)*impl\b/.test(node.name.trim())) {
        continue;
      }
      const effEnd = effectiveRangeEndLine0(node.range);
      const maxIdx = Math.max(0, totalLines - 1);
      const s0 = effectiveRangeStartLine0(node.range, lines, params.languageId, effEnd);
      const e0 = Math.min(maxIdx, Math.max(s0, effEnd));
      const rawNameHint =
        node.selectionRange !== undefined && node.selectionRange.start.line >= s0 ? node.selectionRange.start.line : e0;
      const nameHint = Math.min(e0, Math.max(s0, rawNameHint));
      const def0 = declarationHeadLine(getLine, s0, nameHint, lineComments);
      const rawDefLine = lines[def0] ?? "";
      const defCol0 =
        node.selectionRange !== undefined && node.selectionRange.start.line === def0
          ? adjustLine0Char(def0, node.selectionRange.start.character)
          : node.range.start.line === def0
            ? adjustLine0Char(def0, node.range.start.character)
            : undefined;
      const stmtLine = statementSliceAtCol(rawDefLine, defCol0, "rust") ?? rawDefLine;
      rustTopExported.set(node.name.trim(), isRustPubLine(stmtLine));
    }
  }

  const buildNodes = (
    items: readonly unknown[],
    parent?: { kind: OutlineSymbolKind; qualifiedPrefix: string; exported: boolean; isTraitImpl: boolean },
  ): BuiltOutlineNode[] => {
    const out: BuiltOutlineNode[] = [];
    const seenSameLineTs = new Set<string>();

    for (const rawItem of items) {
      const node = parseRawSymbolNode(rawItem);
      if (node === undefined || isAnonymousSymbolName(node.name)) {
        continue;
      }

      // Unwrap C# `SymbolKind.Namespace` (LSP 3 / VS Code 2) transparently so
      // single and nested block namespaces never consume `--depth` levels.
      if (
        params.languageId === "csharp" &&
        ((kindScheme === "lsp" && node.kind === 3) || (kindScheme === "vscode" && node.kind === 2))
      ) {
        if (node.children.length > 0) {
          out.push(...buildNodes(node.children, parent));
        }
        continue;
      }

      const effEndLine0 = effectiveRangeEndLine0(node.range);
      const maxIdx = Math.max(0, totalLines - 1);
      const clampedStart0 = effectiveRangeStartLine0(node.range, lines, params.languageId, effEndLine0);
      const clampedEnd0 = Math.min(maxIdx, Math.max(clampedStart0, effEndLine0));

      let name = node.name.trim();
      let goReceiver: string | undefined;
      let csTypeParams: string | undefined;
      let csParamList: string | undefined;
      let isCsOperator = false;
      if (params.languageId === "go") {
        const recv = parseGoReceiverSymbol(name);
        if (recv !== undefined) {
          goReceiver = recv.receiver;
          name = recv.member;
        }
      } else if (params.languageId === "csharp") {
        const parsedCs = parseCSharpDocSymbolWithSource(
          node.name,
          node.detail,
          node.kind,
          kindScheme,
          node.range,
          node.selectionRange,
          lines,
        );
        name = parsedCs.bareName;
        csTypeParams = parsedCs.typeParams;
        csParamList = parsedCs.paramList;
        isCsOperator = isCSharpOperatorKind(node.kind, kindScheme);
      }

      const cursor = narrowAnySymbolCursor(
        uri,
        {
          rawName: node.name,
          bareName: name,
          range: node.range,
          ...(node.selectionRange !== undefined ? { selectionRange: node.selectionRange } : {}),
          ...(isCsOperator ? { preserveSelectionRange: true } : {}),
        },
        lines,
        params.languageId,
      );
      const defLine0 = Math.min(clampedEnd0, Math.max(clampedStart0, cursor.line));
      const fullHeadLine = lines[defLine0] ?? "";

      const defChar0 = cursor.line === defLine0 ? cursor.character : undefined;
      const nodeStartChar0 =
        node.range.start.line === clampedStart0
          ? adjustLine0Char(clampedStart0, node.range.start.character)
          : undefined;
      if (isImportOrReexportNode(lines, defLine0, clampedStart0, params.languageId, defChar0, nodeStartChar0)) {
        continue;
      }

      // Collapse duplicate TS `exports.fn = function fn()` sibling entries on the same line.
      if (isTsLike(params.languageId)) {
        const bareTsName = name.includes(".") ? name.split(".").pop() ?? name : name;
        const tsKey = `${defLine0}\u0000${bareTsName}`;
        if (seenSameLineTs.has(tsKey)) {
          continue;
        }
        seenSameLineTs.add(tsKey);
      }

      // When a single-line child (e.g. a field in `pub struct Point { pub x: i32, y: i32 }`
      // or `type Box[T any] struct { Val T }`) shares its line with preceding container
      // syntax, slice to `node.range` columns so visibility and signature belong to the
      // child alone rather than copying the parent header. On C#, Roslyn anchors
      // field/const/event ranges at `VariableDeclaratorSyntax`, so walk backward across
      // wrapped modifiers/generic types and handle brace-initializer multi-declarators.
      const rangeStartChar = adjustLine0Char(node.range.start.line, node.range.start.character);
      const rangeEndChar =
        node.range.end.line === defLine0 ? adjustLine0Char(node.range.end.line, node.range.end.character) : undefined;
      let isInlineChild = false;
      let headLine = fullHeadLine;
      let visibilityLine = fullHeadLine;
      let effStart0 = clampedStart0;
      let docAnchorLine0 = defLine0;
      let csMultiLineHeader: string | undefined;
      if (
        params.languageId === "csharp" &&
        isCSharpDeclaratorKind(node.kind, kindScheme) &&
        node.range.start.line === defLine0
      ) {
        const ctx = resolveCSharpDeclaratorContextInLines(lines, defLine0, rangeStartChar, rangeEndChar);
        isInlineChild = ctx.isInlineChild;
        headLine = ctx.headLine;
        visibilityLine = ctx.visibilityLine;
        if (!ctx.isInlineChild) {
          effStart0 = Math.min(clampedStart0, ctx.declStartLine0);
          docAnchorLine0 = ctx.declStartLine0;
          if (ctx.declStartLine0 < defLine0) {
            csMultiLineHeader = ctx.fullHeader;
          }
        }
      } else {
        const rawIsInlineChild =
          parent !== undefined &&
          clampedStart0 === clampedEnd0 &&
          node.range.start.line === defLine0 &&
          fullHeadLine.slice(0, rangeStartChar).trim().length > 0;
        if (rawIsInlineChild) {
          isInlineChild = true;
          headLine = fullHeadLine.slice(rangeStartChar, rangeEndChar).trim();
          visibilityLine = headLine;
        }
      }

      let hasStatementSlice = false;
      if (!isInlineChild && csMultiLineHeader === undefined) {
        const stmtCol0 = defChar0 ?? (node.range.start.line === defLine0 ? rangeStartChar : undefined);
        const stmtSlice = statementSliceAtCol(fullHeadLine, stmtCol0, params.languageId);
        if (stmtSlice !== undefined && stmtSlice !== fullHeadLine) {
          hasStatementSlice = true;
          headLine = stmtSlice.trim();
          visibilityLine = headLine;
        }
      }

      const kind = mapOutlineSymbolKind({
        lspKind: node.kind,
        kindScheme,
        rawName: node.name,
        bareName: name,
        lines,
        defLine0,
        rangeStartLine0: effStart0,
        rangeEndLine0: clampedEnd0,
        selectionChar0:
          node.selectionRange !== undefined
            ? adjustLine0Char(node.selectionRange.start.line, node.selectionRange.start.character)
            : undefined,
        languageId: params.languageId,
        parentKind: parent?.kind,
        ...(isInlineChild || csMultiLineHeader !== undefined || hasStatementSlice ? { headLineOverride: headLine } : {}),
      });

      const qualifiedName =
        kind === "impl"
          ? node.name.trim()
          : goReceiver !== undefined
            ? `${goReceiver}.${name}`
            : parent !== undefined
              ? `${parent.qualifiedPrefix}${sep}${name}`
              : name;

      const isTraitImpl = params.languageId === "rust" && kind === "impl" && isRustTraitImpl(node.name, headLine);
      let exported =
        parent !== undefined && parent.isTraitImpl
          ? parent.exported
          : computeExportedFlag({
              languageId: params.languageId,
              kind,
              name,
              rawName: node.name,
              headLine: visibilityLine,
              ...(parent !== undefined ? { parent: { kind: parent.kind, exported: parent.exported } } : {}),
              pyDunderAll,
              tsExplicitExports,
              rustTopExported,
            });

      const signature = isInlineChild
        ? extractCompactSignature([headLine], 0, 0, kind, params.languageId, name)
        : csMultiLineHeader !== undefined
          ? extractCompactSignature(
              clampedEnd0 > defLine0 ? [csMultiLineHeader, ""] : [csMultiLineHeader],
              0,
              clampedEnd0 > defLine0 ? 1 : 0,
              kind,
              params.languageId,
              name,
            )
          : hasStatementSlice
            ? extractCompactSignature(
                [
                  headLine,
                  ...lines.slice(
                    defLine0 + 1,
                    Math.min(lines.length, clampedEnd0 + 1, defLine0 + MAX_HEADER_SCAN_LINES + 1),
                  ),
                ],
                0,
                Math.min(clampedEnd0 - defLine0, MAX_HEADER_SCAN_LINES),
                kind,
                params.languageId,
                name,
              )
            : extractCompactSignature(lines, defLine0, clampedEnd0, kind, params.languageId, name);
      const doc = isInlineChild ? undefined : extractAttachedDocSummary(lines, docAnchorLine0, clampedEnd0, params.languageId);

      let children: BuiltOutlineNode[] = [];
      if (OUTLINE_CONTAINER_KINDS.has(kind) && node.children.length > 0) {
        const implTarget = containerAliasesFor(node.name).primary;
        const childPrefix =
          kind === "impl"
            ? parent !== undefined
              ? `${parent.qualifiedPrefix}${sep}${implTarget}`
              : implTarget
            : qualifiedName;
        children = buildNodes(node.children, {
          kind,
          qualifiedPrefix: childPrefix,
          exported,
          isTraitImpl,
        });
      }

      if (params.languageId === "rust" && kind === "impl" && !isTraitImpl) {
        exported = children.some((c) => c.sym.exported);
      }

      const sym: OutlineSymbol = {
        name,
        qualifiedName,
        kind,
        signature,
        startLine: effStart0 + 1,
        endLine: clampedEnd0 + 1,
        defLine: defLine0 + 1,
        exported,
        ...(doc !== undefined ? { doc } : {}),
        ...commentFields(
          kind,
          () => (isInlineChild ? undefined : extractAttachedDocText(lines, docAnchorLine0, clampedEnd0, params.languageId)),
          { line: node.range.start.line, character: rangeStartChar },
          { line: node.range.end.line, character: adjustLine0Char(node.range.end.line, node.range.end.character) },
        ),
      };

      const startChar = node.range.start.line === effStart0 ? node.range.start.character : 0;
      out.push({
        sym,
        rawName: node.name,
        ...(csTypeParams !== undefined ? { csTypeParams } : {}),
        ...(csParamList !== undefined ? { csParamList } : {}),
        ...(isCsOperator ? { isCsOperator: true } : {}),
        startChar,
        children,
      });
    }

    // Disambiguate overloaded C# callable and operator siblings by appending
    // their normalized parameter list (plus generic type parameters when two
    // siblings collide on `bareName + paramList`, e.g. `Create<T>()` vs `Create()`)
    // so every outline `qualifiedName` round-trips cleanly into `body`/`callers`.
    if (params.languageId === "csharp") {
      const isDisambiguatable = (entry: BuiltOutlineNode): boolean =>
        entry.csParamList !== undefined &&
        (entry.sym.kind === "method" ||
          entry.sym.kind === "constructor" ||
          entry.sym.kind === "function" ||
          (entry.sym.kind === "other" && (entry.isCsOperator === true || /\boperator\b/.test(entry.sym.name))));

      const nameCounts = new Map<string, number>();
      const nameParamCounts = new Map<string, number>();
      for (const entry of out) {
        if (!isDisambiguatable(entry)) {
          continue;
        }
        nameCounts.set(entry.sym.name, (nameCounts.get(entry.sym.name) ?? 0) + 1);
        const npKey = `${entry.sym.name}\u0000${entry.csParamList}`;
        nameParamCounts.set(npKey, (nameParamCounts.get(npKey) ?? 0) + 1);
      }
      for (const entry of out) {
        if (!isDisambiguatable(entry)) {
          continue;
        }
        if ((nameCounts.get(entry.sym.name) ?? 0) > 1) {
          const npKey = `${entry.sym.name}\u0000${entry.csParamList}`;
          const tp = (nameParamCounts.get(npKey) ?? 0) > 1 ? (entry.csTypeParams ?? "") : "";
          entry.sym.qualifiedName = `${entry.sym.qualifiedName}${tp}${entry.csParamList}`;
        }
      }
    }

    // Normalize sibling order to source declaration order so servers that return
    // alphabetical trees (e.g. TypeScript `getNavigationTree`) match Rust, Go,
    // and Python and `--budget` drops trailing symbols deterministically.
    out.sort(
      (a, b) =>
        a.sym.startLine - b.sym.startLine ||
        a.sym.defLine - b.sym.defLine ||
        a.startChar - b.startChar ||
        a.sym.endLine - b.sym.endLine,
    );

    return out;
  };

  let built = buildNodes(rawTop);
  if (params.languageId === "rust") {
    const macroItems = scanRustWrapperMacros(lines);
    if (macroItems.length > 0) {
      for (const item of macroItems) {
        if (item.hostContainers.length === 0 && item.kind !== "impl" && !rustTopExported.has(item.name)) {
          rustTopExported.set(item.name, isRustPubLine((lines[item.declLine0] ?? "").slice(item.declChar0)));
        }
      }

      type OutlineParentCtx = {
        kind: OutlineSymbolKind;
        qualifiedPrefix: string;
        exported: boolean;
        isTraitImpl: boolean;
      };

      const makeChildParentCtx = (node: BuiltOutlineNode, parent?: OutlineParentCtx): OutlineParentCtx => {
        const headLine = lines[node.sym.defLine - 1] ?? "";
        const isTrait = node.sym.kind === "impl" && isRustTraitImpl(node.rawName, headLine);
        const implTarget = containerAliasesFor(node.rawName).primary;
        const childPrefix =
          node.sym.kind === "impl"
            ? parent !== undefined
              ? `${parent.qualifiedPrefix}${sep}${implTarget}`
              : implTarget
            : node.sym.qualifiedName;
        return {
          kind: node.sym.kind,
          qualifiedPrefix: childPrefix,
          exported: node.sym.exported,
          isTraitImpl: isTrait,
        };
      };

      const buildSynthNode = (item: RustWrapperMacroItem, parent?: OutlineParentCtx): BuiltOutlineNode => {
        const declLineText = lines[item.declLine0] ?? "";
        const visibilityLine = declLineText.slice(item.declChar0);
        const qualifiedName =
          item.kind === "impl"
            ? item.rawName.trim()
            : parent !== undefined
              ? `${parent.qualifiedPrefix}${sep}${item.name}`
              : item.name;
        const isTrait = item.kind === "impl" && isRustTraitImpl(item.rawName, visibilityLine);
        let exported =
          parent !== undefined && parent.isTraitImpl
            ? parent.exported
            : computeExportedFlag({
                languageId: "rust",
                kind: item.kind,
                name: item.name,
                rawName: item.rawName,
                headLine: visibilityLine,
                ...(parent !== undefined ? { parent: { kind: parent.kind, exported: parent.exported } } : {}),
                rustTopExported,
              });
        const sigLines = lines.slice(item.declLine0, Math.min(lines.length, item.endLine0 + 1));
        if (sigLines.length > 0) {
          if (item.endLine0 === item.declLine0) {
            sigLines[0] =
              item.endChar0 > item.declChar0
                ? sigLines[0].slice(item.declChar0, item.endChar0)
                : sigLines[0].slice(item.declChar0);
          } else {
            sigLines[0] = sigLines[0].slice(item.declChar0);
            if (item.endChar0 > 0) {
              const lastIdx = sigLines.length - 1;
              sigLines[lastIdx] = sigLines[lastIdx].slice(0, item.endChar0);
            }
          }
        }
        const signature = extractCompactSignature(sigLines, 0, Math.max(0, sigLines.length - 1), item.kind, "rust", item.name);
        const startLineText = lines[item.startLine0] ?? "";
        const hasInlinePrefixBeforeItem = startLineText.slice(0, item.startChar0).trim().length > 0;
        const readDoc = (extract: typeof extractAttachedDocSummary): string | undefined =>
          extract(lines, item.declLine0, item.endLine0, "rust") ??
          (item.startLine0 !== item.declLine0 ? extract(lines, item.startLine0, item.endLine0, "rust") : undefined);
        const doc = hasInlinePrefixBeforeItem ? undefined : readDoc(extractAttachedDocSummary);
        const builtNode: BuiltOutlineNode = {
          sym: {
            name: item.name,
            qualifiedName,
            kind: item.kind,
            signature,
            startLine: item.startLine0 + 1,
            endLine: item.endLine0 + 1,
            defLine: item.defLine0 + 1,
            exported,
            ...(doc !== undefined ? { doc } : {}),
            ...commentFields(
              item.kind,
              () => (hasInlinePrefixBeforeItem ? undefined : readDoc(extractAttachedDocText)),
              { line: item.declLine0, character: item.declChar0 },
              { line: item.endLine0, character: item.endChar0 > 0 ? item.endChar0 : (lines[item.endLine0] ?? "").length },
            ),
          },
          rawName: item.rawName,
          startChar: item.startChar0,
          children: [],
        };
        if (item.children.length > 0 && OUTLINE_CONTAINER_KINDS.has(item.kind)) {
          const childCtx = makeChildParentCtx(builtNode, parent);
          builtNode.children = item.children.map((ch) => buildSynthNode(ch, childCtx));
        }
        if (item.kind === "impl" && !isTrait) {
          exported = builtNode.children.some((c) => c.sym.exported);
          builtNode.sym.exported = exported;
        }
        return builtNode;
      };

      const matchesExisting = (existing: BuiltOutlineNode, item: RustWrapperMacroItem): boolean => {
        const itemDef1 = item.defLine0 + 1;
        const itemStart1 = item.startLine0 + 1;
        const itemEnd1 = item.endLine0 + 1;
        if (item.kind === "impl" && existing.sym.kind === "impl") {
          if (
            existing.sym.defLine === itemDef1 ||
            (existing.sym.startLine <= itemEnd1 && itemStart1 <= existing.sym.endLine)
          ) {
            return rustImplHeadersMatch(existing.rawName, item.rawName);
          }
          return false;
        }
        if (existing.sym.name !== item.name) {
          return false;
        }
        return (
          existing.sym.defLine === itemDef1 ||
          (existing.sym.startLine <= itemEnd1 && itemStart1 <= existing.sym.endLine)
        );
      };

      const mergeIntoSiblings = (
        siblings: BuiltOutlineNode[],
        item: RustWrapperMacroItem,
        parent?: OutlineParentCtx,
      ): void => {
        const existing = siblings.find((e) => matchesExisting(e, item));
        if (existing !== undefined) {
          if (item.children.length > 0 && OUTLINE_CONTAINER_KINDS.has(existing.sym.kind)) {
            const childCtx = makeChildParentCtx(existing, parent);
            for (const child of item.children) {
              mergeIntoSiblings(existing.children, child, childCtx);
            }
          }
          return;
        }
        siblings.push(buildSynthNode(item, parent));
      };

      const ensureHostChain = (
        hosts: readonly RustMacroHostContainer[],
      ): { siblings: BuiltOutlineNode[]; parent?: OutlineParentCtx } => {
        let siblings = built;
        let parent: OutlineParentCtx | undefined;
        for (const h of hosts) {
          const hDef1 = h.defLine0 + 1;
          const hStart1 = h.startLine0 + 1;
          const hEnd1 = h.endLine0 + 1;
          let hostNode = siblings.find(
            (e) =>
              e.sym.kind === h.kind &&
              (h.kind === "impl"
                ? (e.sym.defLine === hDef1 || (e.sym.startLine <= hEnd1 && hStart1 <= e.sym.endLine)) &&
                  rustImplHeadersMatch(e.rawName, h.rawName)
                : e.sym.defLine === hDef1 ||
                  (e.sym.startLine <= hEnd1 && hStart1 <= e.sym.endLine && e.sym.name === h.name)),
          );
          if (hostNode === undefined) {
            hostNode = buildSynthNode(
              {
                name: h.name,
                rawName: h.rawName,
                kind: h.kind,
                startLine0: h.startLine0,
                endLine0: h.endLine0,
                defLine0: h.defLine0,
                declLine0: h.declLine0,
                declChar0: h.declChar0,
                endChar0: (lines[h.endLine0] ?? "").length,
                defChar0: 0,
                startChar0: h.startChar0,
                macroDepth: 0,
                hostContainers: [],
                children: [],
              },
              parent,
            );
            siblings.push(hostNode);
          }
          parent = makeChildParentCtx(hostNode, parent);
          siblings = hostNode.children;
        }
        return { siblings, parent };
      };

      for (const item of macroItems) {
        if (item.hostContainers.length > 0) {
          const target = ensureHostChain(item.hostContainers);
          mergeIntoSiblings(target.siblings, { ...item, hostContainers: [] }, target.parent);
        } else {
          mergeIntoSiblings(built, item, undefined);
        }
      }

      const sortAndPropagate = (nodes: BuiltOutlineNode[]): void => {
        nodes.sort(
          (a, b) =>
            a.sym.startLine - b.sym.startLine ||
            a.sym.defLine - b.sym.defLine ||
            a.startChar - b.startChar ||
            a.sym.endLine - b.sym.endLine,
        );
        for (const node of nodes) {
          if (node.children.length > 0) {
            sortAndPropagate(node.children);
          }
          if (node.sym.kind === "impl") {
            const headLine = lines[node.sym.defLine - 1] ?? "";
            if (!isRustTraitImpl(node.rawName, headLine)) {
              node.sym.exported = node.children.some((c) => c.sym.exported);
            }
          }
        }
      };
      sortAndPropagate(built);
    }
  }
  const reexports = extractPublicReexportNodes(lines, params.languageId);
  if (reexports.length > 0) {
    for (const node of reexports) {
      const covered = built.some(
        (existing) =>
          existing.sym.kind === "reexport" &&
          existing.sym.startLine === node.sym.startLine &&
          existing.sym.endLine === node.sym.endLine &&
          existing.startChar === node.startChar,
      );
      if (!covered) {
        built.push(node);
      }
    }
    built.sort(
      (a, b) =>
        a.sym.startLine - b.sym.startLine ||
        a.sym.defLine - b.sym.defLine ||
        a.startChar - b.startChar ||
        a.sym.endLine - b.sym.endLine,
    );
  }
  const rawActiveSymbolCount = built.length;
  if (params.exportedOnly) {
    built = filterExportedNodes(built);
  }

  let compiledMatch: RegExp | undefined;
  let matchPattern: string | undefined;
  if (typeof params.match === "string" && params.match.length > 0) {
    const compiled = compileOutlineMatchPattern(params.match);
    if (!compiled.ok) {
      return { status: "not-found", message: compiled.message };
    }
    compiledMatch = compiled.regex;
    matchPattern = compiled.pattern;
  }
  const kindSet =
    Array.isArray(params.kinds) && params.kinds.length > 0 ? new Set<OutlineSymbolKind>(params.kinds) : undefined;
  const hasFilter = compiledMatch !== undefined || kindSet !== undefined;
  const depthSpecified = params.depthSpecified === true;
  const baseDepth = Number.isInteger(params.depth) && params.depth >= 1 ? params.depth : DEFAULT_OUTLINE_DEPTH;
  // When filtering with `--match` or `--kind` and `--depth` was NOT explicitly
  // passed, traverse nested container children before filtering so methods
  // inside `impl`/`class` blocks are matched instead of hidden by depth collapse.
  const pruneDepth = !depthSpecified && hasFilter ? Number.POSITIVE_INFINITY : baseDepth;
  let allTopLevel = built.map((node) => pruneToDepth(node, 1, pruneDepth));
  if (hasFilter) {
    allTopLevel = filterOutlineSymbols(allTopLevel, compiledMatch, kindSet);
  }
  if (params.noDoc === true) {
    allTopLevel = withoutOutlineDocs(allTopLevel);
  }
  if (params.comments === true) {
    const root = params.workspaceRoot ?? "";
    const inWorkspace = root !== "" && isInsideWorkspace(canonFile, root);
    const wholeFile = isTestFilePath(params.languageId, canonFile, root, inWorkspace);
    const spans = wholeFile ? [] : findTestSpans(params.languageId, canonFile, lines);
    markTests(allTopLevel, (line0) => wholeFile || isInSpans(spans, line0));
  }

  const budget = Number.isInteger(params.budget) && params.budget > 0 ? params.budget : 0;
  // Preserve explicit-budget contract for direct callers that omit `budgetSpecified`
  // while passing a custom non-default budget; default-budget calls use progressive compaction.
  const budgetSpecified = params.budgetSpecified ?? (budget !== DEFAULT_OUTLINE_BUDGET);
  const sized = applyOutlineBudget(allTopLevel, {
    budget,
    budgetSpecified,
    depth: baseDepth,
    depthSpecified,
    zeroMeansUnlimited: true,
    filterActive: hasFilter,
    byteAware: true,
  });

  const inactiveCfgHint =
    params.languageId === "rust" &&
    !hasFilter &&
    rawActiveSymbolCount === 0 &&
    sized.symbols.length === 0 &&
    !sized.truncated &&
    hasInactiveRustCfgItems(rawText);

  return {
    status: "ok",
    result: {
      file: canonFile,
      languageId: params.languageId,
      totalLines,
      symbols: sized.symbols,
      truncated: sized.truncated,
      omittedCount: sized.omittedCount,
      ...(sized.compaction !== undefined ? { compaction: sized.compaction } : {}),
      ...(matchPattern !== undefined ? { match: matchPattern } : {}),
      ...(kindSet !== undefined ? { kinds: [...kindSet] } : {}),
      ...(inactiveCfgHint ? { inactiveCfgHint: true } : {}),
    },
  };
}

const RUST_CFG_ITEM_DECL_RE =
  /(?:macro_rules\s*!(?:$|\s|[A-Za-z_])|\bextern\s*\{|\b(?:mod|fn|struct|enum|trait|impl|const|static|type|union|macro)\b)/;

/** Strip Rust line/nested-block comments, raw/normal/byte/c strings, and char
 *  literals into whitespace while preserving newlines, so lexical `#[cfg(...)]`
 *  detection ignores comments and string literals. */
function stripRustCommentsAndStrings(rawText: string): string {
  const out: string[] = [];
  let i = 0;
  const n = rawText.length;

  while (i < n) {
    const ch = rawText[i];

    // Line comment `//...`
    if (ch === "/" && rawText[i + 1] === "/") {
      const nl = rawText.indexOf("\n", i + 2);
      out.push(" ");
      if (nl >= 0) {
        out.push("\n");
        i = nl + 1;
      } else {
        i = n;
      }
      continue;
    }

    // Nested Rust block comment `/* ... */`
    if (ch === "/" && rawText[i + 1] === "*") {
      let depth = 1;
      i += 2;
      out.push(" ");
      while (i < n && depth > 0) {
        if (rawText[i] === "/" && rawText[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (rawText[i] === "*" && rawText[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (rawText[i] === "\n") {
            out.push("\n");
          }
          i += 1;
        }
      }
      continue;
    }

    // Raw string `r#"..."#`, `br#"..."#`, `cr#"..."#`
    if (ch === "r" || ((ch === "b" || ch === "c") && rawText[i + 1] === "r")) {
      const prev = i > 0 ? rawText[i - 1] : "";
      if (!/[A-Za-z0-9_]/.test(prev)) {
        const rIdx = ch === "r" ? i : i + 1;
        let k = rIdx + 1;
        while (k < n && rawText[k] === "#") {
          k += 1;
        }
        if (rawText[k] === '"') {
          const hashes = k - (rIdx + 1);
          out.push(" ");
          i = k + 1;
          while (i < n) {
            if (rawText[i] === '"') {
              let matched = true;
              for (let h = 1; h <= hashes; h++) {
                if (rawText[i + h] !== "#") {
                  matched = false;
                  break;
                }
              }
              if (matched) {
                i += hashes + 1;
                break;
              }
            }
            if (rawText[i] === "\n") {
              out.push("\n");
            }
            i += 1;
          }
          continue;
        }
      }
    }

    // Standard / byte / c string literal `"..."`
    if (ch === '"') {
      out.push(" ");
      i += 1;
      while (i < n) {
        if (rawText[i] === "\\") {
          i += 2;
          continue;
        }
        if (rawText[i] === '"') {
          i += 1;
          break;
        }
        if (rawText[i] === "\n") {
          out.push("\n");
        }
        i += 1;
      }
      continue;
    }

    // Char literal `'x'`, `'\n'`, `'\x7f'`, `'\u{1F600}'` (never lifetimes `'a`).
    if (ch === "'") {
      const m = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'/.exec(rawText.slice(i, i + 16));
      if (m !== null) {
        out.push(" ");
        i += m[0].length;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function skipBalancedBrackets(text: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === "[") {
      depth += 1;
    } else if (text[i] === "]") {
      depth -= 1;
    }
    i += 1;
  }
  return depth === 0 ? i : -1;
}

function skipBalancedBraces(text: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === "{") {
      depth += 1;
    } else if (text[i] === "}") {
      depth -= 1;
    }
    i += 1;
  }
  return depth === 0 ? i : -1;
}

/** Detect whether a Rust source file contains `#[cfg(...)]` or `#![cfg_attr(...)]`
 *  gating real Rust item declarations (`mod`, `fn`, `struct`, `enum`, `trait`,
 *  `impl`, `const`, `static`, `type`, `macro_rules!`), ignoring comments and
 *  string literals. */
export function hasInactiveRustCfgItems(rawText: string): boolean {
  if (rawText.trim().length === 0) {
    return false;
  }
  const stripped = stripRustCommentsAndStrings(rawText);
  if (!stripped.includes("cfg")) {
    return false;
  }

  // Crate/module inner `#![cfg(...)]` or `#![cfg_attr(...)]` with item declarations present.
  const innerCfgRe = /#\s*!\s*\[\s*cfg(?:_attr)?\s*\(/g;
  let innerMatch: RegExpExecArray | null;
  while ((innerMatch = innerCfgRe.exec(stripped)) !== null) {
    const openBracket = stripped.indexOf("[", innerMatch.index);
    const afterAttr = openBracket >= 0 ? skipBalancedBrackets(stripped, openBracket) : -1;
    if (afterAttr > 0 && RUST_CFG_ITEM_DECL_RE.test(stripped.slice(afterAttr))) {
      return true;
    }
  }

  // Outer `#[cfg(...)]` followed (across chained attributes / `if #[cfg(...)] {` /
  // visibility/safety/async modifiers) by a Rust item declaration keyword.
  const outerCfgRe = /#\s*\[\s*cfg\s*\(/g;
  let outerMatch: RegExpExecArray | null;
  while ((outerMatch = outerCfgRe.exec(stripped)) !== null) {
    const openBracket = stripped.indexOf("[", outerMatch.index);
    let pos = openBracket >= 0 ? skipBalancedBrackets(stripped, openBracket) : -1;
    if (pos < 0) {
      continue;
    }
    while (pos < stripped.length) {
      while (pos < stripped.length && /\s/.test(stripped[pos])) {
        pos += 1;
      }
      if (stripped[pos] === "#" && stripped[pos + 1] !== "!") {
        const nextOpen = stripped.indexOf("[", pos + 1);
        const between = nextOpen >= 0 ? stripped.slice(pos + 1, nextOpen) : "";
        if (nextOpen >= 0 && /^\s*$/.test(between)) {
          const afterNext = skipBalancedBrackets(stripped, nextOpen);
          if (afterNext > pos) {
            pos = afterNext;
            continue;
          }
        }
      }
      if (stripped[pos] === "{") {
        // Handles `cfg_if! { if #[cfg(...)] { ... } }` blocks (including blocks with
        // leading `use` / `pub use` / `extern crate` statements) and trailing
        // `else { ... }` fallback arms without scanning past `}`.
        const closeAfter = skipBalancedBraces(stripped, pos);
        const blockBody =
          closeAfter > pos ? stripped.slice(pos + 1, closeAfter - 1) : stripped.slice(pos + 1);
        if (RUST_CFG_ITEM_DECL_RE.test(blockBody)) {
          return true;
        }
        if (closeAfter > pos) {
          let afterClose = closeAfter;
          while (afterClose < stripped.length && /\s/.test(stripped[afterClose])) {
            afterClose += 1;
          }
          const elseMatch = /^else\b\s*\{/.exec(stripped.slice(afterClose));
          if (elseMatch !== null) {
            const elseOpen = afterClose + elseMatch[0].length - 1;
            const elseCloseAfter = skipBalancedBraces(stripped, elseOpen);
            const elseBody =
              elseCloseAfter > elseOpen
                ? stripped.slice(elseOpen + 1, elseCloseAfter - 1)
                : stripped.slice(elseOpen + 1);
            if (RUST_CFG_ITEM_DECL_RE.test(elseBody)) {
              return true;
            }
          }
        }
        break;
      }
      break;
    }
    const tail = stripped.slice(pos);
    if (
      /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s*\{|(?:extern\s+)?(?:macro_rules\s*!(?:$|\s|[A-Za-z_])|(?:mod|fn|struct|enum|trait|impl|const|static|type|union|macro)\b))/.test(
        tail,
      )
    ) {
      return true;
    }
  }

  return false;
}

const OUTLINE_EXTRA_SKIP_DIRS = new Set([
  "spikes",
  "scratch",
  "sessions",
]);

function isInsideOutlineWorkspace(candidate: string, canonWorkspaceRoot: string): boolean {
  if (candidate === canonWorkspaceRoot) {
    return true;
  }
  const prefix = canonWorkspaceRoot.endsWith(path.sep) ? canonWorkspaceRoot : `${canonWorkspaceRoot}${path.sep}`;
  return candidate.startsWith(prefix);
}

function outlineRelPath(absFile: string, canonWorkspaceRoot: string): string {
  const realFile = canonicalRoot(absFile);
  if (isInsideOutlineWorkspace(realFile, canonWorkspaceRoot)) {
    const rel = path.relative(canonWorkspaceRoot, realFile);
    if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return realFile;
}

function isGeneratedOutlineFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".d.ts") || lower.endsWith(".pb.go") || lower.endsWith(".g.cs");
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Heuristic test-file classifier used for deterministic directory sorting
 *  (production files ahead of test files). */
export function isOutlineDirTestFile(relPath: string, languageId: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  const segments = norm.split("/");
  const base = segments[segments.length - 1] ?? "";
  const lowerBase = base.toLowerCase();
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i].toLowerCase();
    if (
      seg === "test" ||
      seg === "tests" ||
      seg === "__tests__" ||
      seg === "spec" ||
      seg === "specs" ||
      seg.endsWith(".tests") ||
      seg.endsWith(".test")
    ) {
      return true;
    }
  }
  if (languageId === "go" && lowerBase.endsWith("_test.go")) {
    return true;
  }
  if (
    (languageId === "typescript" ||
      languageId === "typescriptreact" ||
      languageId === "javascript" ||
      languageId === "javascriptreact") &&
    /\.(?:test|spec)\.[jt]sx?$/i.test(base)
  ) {
    return true;
  }
  if (
    languageId === "python" &&
    (lowerBase.startsWith("test_") || lowerBase.endsWith("_test.py") || lowerBase === "conftest.py")
  ) {
    return true;
  }
  if (languageId === "rust" && (lowerBase === "tests.rs" || lowerBase.endsWith("_test.rs") || lowerBase.endsWith("_tests.rs"))) {
    return true;
  }
  if (languageId === "csharp" && /(?:tests?|specs?)\.cs$/i.test(base)) {
    return true;
  }
  return false;
}

export interface CollectedOutlineDirFiles {
  files: Array<{ file: string; relPath: string; languageId: string; isTest: boolean }>;
  totalFiles: number;
  omittedFiles: number;
}

/** Recursively collect workspace-owned supported code files under `dirPaths`,
 *  skipping build/vendor/hidden directories and generated files, sorting
 *  production files ahead of test files then workspace-relative path ascending,
 *  and capping at `maxFiles` (default `DEFAULT_OUTLINE_DIR_MAX_FILES = 60`). */
export function collectOutlineDirectoryFiles(
  dirPaths: readonly string[],
  workspaceRoot: string,
  opts?: { maxFiles?: number; outDiscovered?: Set<string> },
): CollectedOutlineDirFiles {
  const canonWs = canonicalRoot(workspaceRoot);
  const maxFiles =
    opts?.maxFiles !== undefined && Number.isInteger(opts.maxFiles) && opts.maxFiles >= 1
      ? opts.maxFiles
      : DEFAULT_OUTLINE_DIR_MAX_FILES;
  const visitedDirs = new Set<string>();
  const seenFiles = new Set<string>();
  const collected: Array<{ file: string; relPath: string; languageId: string; isTest: boolean }> = [];

  const visitDir = (absDir: string, allowedRoot: string): void => {
    const canonDir = canonicalRoot(absDir);
    if (visitedDirs.has(canonDir) || !isInsideOutlineWorkspace(canonDir, allowedRoot)) {
      return;
    }
    visitedDirs.add(canonDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(canonDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = entry.name;
      const fullPath = path.join(canonDir, name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const st = fs.statSync(fullPath);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        if (isIgnoredScanDir(name, { skipHidden: true }) || OUTLINE_EXTRA_SKIP_DIRS.has(name.toLowerCase())) {
          continue;
        }
        visitDir(fullPath, allowedRoot);
        continue;
      }
      if (!isFile) {
        continue;
      }
      if (isGeneratedOutlineFile(name)) {
        continue;
      }
      const ext = path.extname(name).toLowerCase();
      if (!OUTLINE_DIR_EXTENSIONS.has(ext)) {
        continue;
      }
      const canonFile = canonicalRoot(fullPath);
      if (seenFiles.has(canonFile) || !isInsideOutlineWorkspace(canonFile, allowedRoot)) {
        continue;
      }
      const languageId = languageForFile(canonFile);
      if (languageId === undefined) {
        continue;
      }
      seenFiles.add(canonFile);
      const relPath = outlineRelPath(canonFile, canonWs);
      collected.push({
        file: canonFile,
        relPath,
        languageId,
        isTest: isOutlineDirTestFile(relPath, languageId),
      });
    }
  };

  for (const rawDir of dirPaths) {
    const canonRootDir = canonicalRoot(rawDir);
    const allowedRoot = isInsideOutlineWorkspace(canonRootDir, canonWs) ? canonWs : canonRootDir;
    visitDir(canonRootDir, allowedRoot);
  }

  if (opts?.outDiscovered !== undefined) {
    for (const f of seenFiles) {
      opts.outDiscovered.add(f);
    }
  }

  collected.sort((a, b) => Number(a.isTest) - Number(b.isTest) || compareCodeUnit(a.relPath, b.relPath));
  const totalFiles = collected.length;
  const kept = collected.slice(0, maxFiles);
  return {
    files: kept,
    totalFiles,
    omittedFiles: Math.max(0, totalFiles - kept.length),
  };
}

const COMPACT_KIND_ORDER: readonly OutlineSymbolKind[] = [
  "module",
  "struct",
  "enum",
  "trait",
  "interface",
  "class",
  "type",
  "impl",
  "function",
  "method",
  "constructor",
  "constant",
  "variable",
  "field",
  "macro",
  "reexport",
  "import",
  "other",
];

function compactKindLabel(kind: OutlineSymbolKind): string {
  switch (kind) {
    case "function":
      return "fn";
    case "constant":
      return "const";
    case "variable":
      return "var";
    case "module":
      return "mod";
    case "constructor":
      return "ctor";
    case "other":
      return "sym";
    default:
      return kind;
  }
}

interface CompactKindGroup {
  kind: OutlineSymbolKind;
  label: string;
  names: string[];
}

function collectCompactSummaryGroups(symbols: readonly OutlineSymbol[]): CompactKindGroup[] {
  const byKind = new Map<OutlineSymbolKind, string[]>();
  const seenPerKind = new Map<OutlineSymbolKind, Set<string>>();
  const addSym = (kind: OutlineSymbolKind, rawName: string): void => {
    let name = rawName.trim();
    if (kind === "impl" && name.startsWith("impl ")) {
      name = name.slice(5).trim();
    }
    if (name.length === 0) {
      return;
    }
    let seen = seenPerKind.get(kind);
    if (seen === undefined) {
      seen = new Set<string>();
      seenPerKind.set(kind, seen);
    }
    if (seen.has(name)) {
      return;
    }
    seen.add(name);
    let list = byKind.get(kind);
    if (list === undefined) {
      list = [];
      byKind.set(kind, list);
    }
    list.push(name);
  };

  const visit = (sym: OutlineSymbol, isTopLevel: boolean): void => {
    const hasChildren = sym.children !== undefined && sym.children.length > 0;
    if (hasChildren && sym.kind === "impl") {
      for (const child of sym.children!) {
        visit(child, false);
      }
      return;
    }
    addSym(sym.kind, isTopLevel ? sym.name : sym.qualifiedName || sym.name);
    if (hasChildren) {
      for (const child of sym.children!) {
        visit(child, false);
      }
    }
  };

  for (const sym of symbols) {
    visit(sym, true);
  }

  const groups: CompactKindGroup[] = [];
  for (const kind of COMPACT_KIND_ORDER) {
    const names = byKind.get(kind);
    if (names !== undefined && names.length > 0) {
      groups.push({ kind, label: compactKindLabel(kind), names });
    }
  }
  return groups;
}

/** Render one file's outline as a single grouped summary line
 *  (`relPath (N lines): struct A, B; fn c, d`), optionally limiting total
 *  displayed symbol names to `maxNames` with a `+{omitted} more` suffix. */
export function formatCompactDirectoryOutlineLine(
  result: OutlineResult,
  relPath: string,
  opts?: {
    exportedOnly?: boolean;
    implicitExportedDefault?: boolean;
    match?: string;
    kinds?: readonly OutlineSymbolKind[];
    maxNames?: number;
  },
): string {
  const prefix = `${relPath} (${result.totalLines} lines): `;
  if (result.symbols.length === 0) {
    const matchPat = opts?.match ?? result.match;
    if (matchPat !== undefined && matchPat.length > 0) {
      return `${prefix}(0 symbols matching /${matchPat}/i)`;
    }
    const kinds = opts?.kinds ?? result.kinds;
    if (kinds !== undefined && kinds.length > 0) {
      return `${prefix}(0 symbols matching --kind ${kinds.join(",")})`;
    }
    if (result.inactiveCfgHint === true) {
      return `${prefix}(0 active symbols; file contains inactive #[cfg(...)] items)`;
    }
    if (opts?.exportedOnly === true) {
      return opts.implicitExportedDefault === true
        ? `${prefix}(0 exported symbols; pass --all to include private/test items)`
        : `${prefix}(0 exported symbols)`;
    }
    return `${prefix}(0 symbols)`;
  }
  const groups = collectCompactSummaryGroups(result.symbols);
  if (groups.length === 0) {
    return `${prefix}(0 symbols)`;
  }
  const totalNames = groups.reduce((sum, g) => sum + g.names.length, 0);
  const maxNames = opts?.maxNames !== undefined && opts.maxNames >= 0 ? opts.maxNames : totalNames;
  if (maxNames === 0) {
    return `${prefix}${totalNames} ${totalNames === 1 ? "symbol" : "symbols"}`;
  }
  const parts: string[] = [];
  let remaining = maxNames;
  let shown = 0;
  for (const g of groups) {
    if (remaining <= 0) {
      break;
    }
    const take = g.names.slice(0, remaining);
    if (take.length > 0) {
      parts.push(`${g.label} ${take.join(", ")}`);
      shown += take.length;
      remaining -= take.length;
    }
  }
  const omitted = totalNames - shown;
  const body = omitted > 0 ? `${parts.join("; ")}; +${omitted} more` : parts.join("; ");
  return `${prefix}${body}`;
}

/** Canonical text formatter for a single `OutlineResult`, including the clean
 *  zero-match note when `--match` or `--kind` matched 0 symbols. */
export function formatOutlineResultText(
  result: OutlineResult,
  workspaceRoot: string,
  opts?: { match?: string; kinds?: readonly OutlineSymbolKind[]; implicitExportedDefault?: boolean },
): string {
  const canonWs = canonicalRoot(workspaceRoot);
  const header = `${outlineRelPath(result.file, canonWs)} (${result.languageId}, ${result.totalLines} lines)`;
  const lines = [header];
  const matchPat = opts?.match ?? result.match;
  const kindList = opts?.kinds ?? result.kinds;
  if (result.symbols.length === 0 && !result.truncated) {
    const zeroMatch = zeroMatchLine(matchPat, kindList);
    if (zeroMatch !== undefined) {
      lines.push(zeroMatch);
    } else if (result.inactiveCfgHint === true) {
      lines.push("  (0 active symbols; file contains inactive #[cfg(...)] items)");
    } else if (opts?.implicitExportedDefault === true) {
      lines.push("  (0 exported symbols; pass --all to include private/test items)");
    }
  } else if (result.symbols.length > 0) {
    for (const sym of result.symbols) {
      lines.push(...renderOutlineSymbolLines(sym, 1));
    }
  }
  if (result.compaction !== undefined) {
    lines.push(formatOutlineCompactionFooter(result.compaction));
  }
  if (result.truncated && result.omittedCount > 0) {
    lines.push(formatOutlineOmittedSymbolsFooter(result.omittedCount));
  }
  return lines.join("\n");
}

export interface DirectoryOutlineBudgetItem {
  file: string;
  ok: boolean;
  result?: OutlineResult;
  error?: { code: string; message: string };
}

export interface DirectoryOutlineBudgetOutcome<T extends DirectoryOutlineBudgetItem> {
  items: T[];
  text: string;
  compacted: boolean;
  omittedFiles: number;
}

function formatDirOmittedFooter(capOmitted: number, budgetOmitted: number): string {
  const total = capOmitted + budgetOmitted;
  if (total <= 0) {
    return "";
  }
  const unit = total === 1 ? "file" : "files";
  if (budgetOmitted > 0 && capOmitted > 0) {
    return `... (+${total} more ${unit} omitted by cap/--budget; filter with --match <re> or target a subdirectory)`;
  }
  if (budgetOmitted > 0) {
    return `... (+${budgetOmitted} more ${unit} omitted by --budget; filter with --match <re> or target a subdirectory)`;
  }
  return `... (+${capOmitted} more ${unit} omitted by ${DEFAULT_OUTLINE_DIR_MAX_FILES}-file cap; filter with --match <re> or target a subdirectory)`;
}

/** Enforce a shared shell-safe token budget across directory outline items:
 *  renders full sections when they fit, compacts to grouped one-line
 *  `relPath (N lines): struct A, B; fn c, d` summaries BEFORE dropping trailing
 *  files whole, and keeps default output strictly `<= OUTLINE_SHELL_SAFE_BYTES`. */
export function budgetDirectoryOutlineResults<T extends DirectoryOutlineBudgetItem>(params: {
  items: readonly T[];
  workspaceRoot: string;
  budget: number;
  budgetSpecified: boolean;
  capOmittedFiles: number;
  exportedOnly: boolean;
  implicitExportedDefault?: boolean;
  match?: string;
  kinds?: readonly OutlineSymbolKind[];
}): DirectoryOutlineBudgetOutcome<T> {
  const {
    items,
    workspaceRoot,
    budget,
    budgetSpecified,
    capOmittedFiles,
    exportedOnly,
    implicitExportedDefault,
    match,
    kinds,
  } = params;
  const canonWs = canonicalRoot(workspaceRoot);
  const hasFilter = (match !== undefined && match.length > 0) || (kinds !== undefined && kinds.length > 0);
  const defaultNotice =
    implicitExportedDefault === true
      ? "(directory default: --exported --depth 1; pass --all to include private/test items)"
      : "";
  const formatItemFull = (item: T): string => {
    if (!item.ok || item.result === undefined) {
      const err = item.error ?? { code: "internal", message: "outline failed" };
      return `${item.file}: ${err.code}: ${err.message}`;
    }
    return formatOutlineResultText(item.result, canonWs, { match, kinds, implicitExportedDefault });
  };

  // In filtered directory mode, skip zero-match files in text rendering so
  // matching files receive the full budget instead of empty file headers.
  let renderItems: T[] = [...items];
  let zeroMatchNote = "";
  if (hasFilter) {
    const nonEmpty = items.filter((it) => !it.ok || (it.result !== undefined && it.result.symbols.length > 0));
    const zeroCount = items.length - nonEmpty.length;
    if (nonEmpty.length === 0 && items.length > 0) {
      const note =
        match !== undefined && match.length > 0
          ? `(0 symbols matching /${match}/i across ${items.length} ${items.length === 1 ? "file" : "files"})`
          : `(0 symbols matching --kind ${(kinds ?? []).join(",")} across ${items.length} ${items.length === 1 ? "file" : "files"})`;
      const capFooter = formatDirOmittedFooter(capOmittedFiles, 0);
      return {
        items: [...items],
        text: capFooter.length > 0 ? `${note}\n${capFooter}` : note,
        compacted: false,
        omittedFiles: capOmittedFiles,
      };
    }
    if (zeroCount > 0) {
      renderItems = nonEmpty;
      zeroMatchNote = `(${zeroCount} other ${zeroCount === 1 ? "file" : "files"} had 0 matching symbols)`;
    }
  }

  const capFooter = formatDirOmittedFooter(capOmittedFiles, 0);
  const attachFooters = (body: string, extraFooters: readonly string[]): string => {
    const parts = [body, ...extraFooters.filter((f) => f.length > 0)];
    return parts.filter((p) => p.length > 0).join("\n");
  };

  // Unlimited (`--budget 0`): full standard sections.
  if (!Number.isInteger(budget) || budget <= 0) {
    const full = renderItems.map(formatItemFull).join("\n---\n");
    return {
      items: [...items],
      text: attachFooters(full, [zeroMatchNote, defaultNotice, capFooter]),
      compacted: false,
      omittedFiles: capOmittedFiles,
    };
  }

  const maxBytes = budgetSpecified ? budget * 4 : Math.min(budget * 4, OUTLINE_SHELL_SAFE_BYTES);

  // Tier 0: full standard sections fit untouched.
  const fullText = attachFooters(
    renderItems.map(formatItemFull).join("\n---\n"),
    [zeroMatchNote, defaultNotice, capFooter],
  );
  if (Buffer.byteLength(fullText, "utf8") <= maxBytes) {
    return {
      items: [...items],
      text: fullText,
      compacted: false,
      omittedFiles: capOmittedFiles,
    };
  }

  // Tier 1: omit docs only (still full line-numbered signatures) if default budget.
  if (!budgetSpecified) {
    const compaction: OutlineCompaction = { stage: "docs-omitted", budgetTokens: budget };
    const bare = renderItems.map((it) =>
      it.result === undefined
        ? it
        : { ...it, result: { ...it.result, symbols: withoutOutlineDocs(it.result.symbols) } },
    );
    const assemble = (rendered: readonly T[], docsShown: number, docsTotal: number): string => {
      const what = docsShown > 0 ? `${docsTotal - docsShown} of ${docsTotal} doc summaries` : "doc summaries";
      return attachFooters(rendered.map(formatItemFull).join("\n---\n"), [
        zeroMatchNote,
        defaultNotice,
        `... (compacted: ${what} omitted to fit ${budget}-token budget; filter with --match <re> or --exported)`,
        capFooter,
      ]);
    };
    const docsTotal = renderItems.reduce((sum, it) => sum + countOutlineDocs(it.result?.symbols ?? []), 0);
    if (Buffer.byteLength(assemble(bare, 0, docsTotal), "utf8") <= maxBytes) {
      const filled = fillOutlineDocs(
        bare.map((it, i) => ({
          symbols: it.result?.symbols ?? [],
          original: renderItems[i].result?.symbols ?? [],
          compaction,
        })),
        maxBytes - Buffer.byteLength(assemble(bare, 1, docsTotal), "utf8"),
      );
      const shown = bare.map((it, i) =>
        it.result === undefined ? it : { ...it, result: { ...it.result, symbols: filled[i].symbols } },
      );
      const docsShown = filled.reduce((sum, f) => sum + countOutlineDocs(f.symbols), 0);
      const byItem = new Map(renderItems.map((it, i) => [it, i]));
      return {
        items: items.map((it) => {
          const i = byItem.get(it);
          return it.result === undefined
            ? it
            : { ...it, result: { ...it.result, ...(i !== undefined ? filled[i] : {}) } };
        }),
        text: assemble(shown, docsShown, docsTotal),
        compacted: false,
        omittedFiles: capOmittedFiles,
      };
    }
  }

  // Tier 2: compact grouped one-line per-file summaries (`relPath (N lines): struct A, B; fn c, d`)
  // BEFORE dropping any trailing file whole so large directories fit all files cleanly.
  const compactFooter = `... (compacted to grouped summaries to fit ${budget}-token budget; filter with --match <re> or target a single file/subdirectory)`;
  const nameCounts: number[] = renderItems.map((it) => {
    if (!it.ok || it.result === undefined) {
      return 0;
    }
    return collectCompactSummaryGroups(it.result.symbols).reduce((sum, g) => sum + g.names.length, 0);
  });
  const maxNameCaps: number[] = [...nameCounts];
  const renderCompactLine = (idx: number): string => {
    const it = renderItems[idx];
    if (!it.ok || it.result === undefined) {
      const err = it.error ?? { code: "internal", message: "outline failed" };
      return `${it.file}: ${err.code}: ${err.message}`;
    }
    return formatCompactDirectoryOutlineLine(it.result, outlineRelPath(it.result.file, canonWs), {
      exportedOnly,
      implicitExportedDefault,
      match,
      kinds,
      maxNames: maxNameCaps[idx],
    });
  };
  let compactLines = renderItems.map((_, idx) => renderCompactLine(idx));
  const assembleCompact = (lines: readonly string[], budgetOmitted: number): string =>
    attachFooters(lines.join("\n"), [
      zeroMatchNote,
      defaultNotice,
      compactFooter,
      formatDirOmittedFooter(capOmittedFiles, budgetOmitted),
    ]);

  let text = assembleCompact(compactLines, 0);
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return {
      items: [...items],
      text,
      compacted: true,
      omittedFiles: capOmittedFiles,
    };
  }

  // Tier 2b: water-fill trim the longest grouped summary lines while retaining EVERY file.
  while (Buffer.byteLength(text, "utf8") > maxBytes) {
    let bestIdx = -1;
    let bestLen = -1;
    for (let i = 0; i < compactLines.length; i++) {
      if (maxNameCaps[i] > 0) {
        const len = Buffer.byteLength(compactLines[i], "utf8");
        if (len > bestLen) {
          bestLen = len;
          bestIdx = i;
        }
      }
    }
    if (bestIdx < 0) {
      break;
    }
    maxNameCaps[bestIdx] = maxNameCaps[bestIdx] > 4 ? Math.floor(maxNameCaps[bestIdx] / 2) : maxNameCaps[bestIdx] - 1;
    compactLines[bestIdx] = renderCompactLine(bestIdx);
    text = assembleCompact(compactLines, 0);
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return {
      items: [...items],
      text,
      compacted: true,
      omittedFiles: capOmittedFiles,
    };
  }

  // Tier 3: extreme tight budget — drop failed files from the tail first before
  // ever dropping resolved files (keeping at least 1) so partial-success
  // batches preserve surviving `ok` items, zero-match items, and exit `0`.
  const keptIndices = compactLines.map((_, i) => i);
  let budgetOmitted = 0;
  while (keptIndices.length > 1 && Buffer.byteLength(text, "utf8") > maxBytes) {
    let dropPos = -1;
    for (let pos = keptIndices.length - 1; pos >= 0; pos--) {
      if (!renderItems[keptIndices[pos]].ok) {
        dropPos = pos;
        break;
      }
    }
    if (dropPos >= 0) {
      keptIndices.splice(dropPos, 1);
    } else {
      keptIndices.pop();
    }
    budgetOmitted = compactLines.length - keptIndices.length;
    text = assembleCompact(
      keptIndices.map((idx) => compactLines[idx]),
      budgetOmitted,
    );
  }
  const keptIndexSet = new Set(keptIndices);
  const droppedRenderSet = new Set<T>();
  for (let i = 0; i < renderItems.length; i++) {
    if (!keptIndexSet.has(i)) {
      droppedRenderSet.add(renderItems[i]);
    }
  }
  const keptItems = budgetOmitted > 0 ? items.filter((it) => !droppedRenderSet.has(it)) : [...items];
  return {
    items: keptItems,
    text,
    compacted: true,
    omittedFiles: capOmittedFiles + budgetOmitted,
  };
}
