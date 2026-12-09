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
import { pathToFileURL } from "url";
import { isGoExportedName, parseGoReceiverSymbol } from "../core/goExtraction";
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
  skipCSharpStringOrChar,
  stripCSharpLineComment,
  stripLeadingCSharpAttributes,
  stripLeadingRustAttributes,
  stripLeadingTsDecorators,
  type DocumentSymbolCapable,
  type OutlineSymbolKind,
} from "./addressing";
import { canonicalRoot } from "./paths";

export type { OutlineSymbolKind };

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
  children?: OutlineSymbol[];
}

export interface OutlineResult {
  file: string;
  languageId: string;
  totalLines: number;
  symbols: OutlineSymbol[];
  truncated: boolean;
  omittedCount: number;
}

export interface OutlineParams {
  file: string;
  languageId: string;
  exportedOnly: boolean;
  depth: number;
  /** Non-negative token budget (0 = unlimited). */
  budget: number;
}

export type OutlineOutcomeData =
  | { status: "ok"; result: OutlineResult }
  | { status: "not-found"; message: string };

export const DEFAULT_OUTLINE_DEPTH = 2;
export const DEFAULT_OUTLINE_BUDGET = 0;

const MAX_DOC_SUMMARY_CHARS = 240;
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

function clampDocSummary(raw: string): string | undefined {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  if (cleaned.length <= MAX_DOC_SUMMARY_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_DOC_SUMMARY_CHARS - 3).trimEnd()}...`;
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

function extractPythonBodyDocstring(lines: readonly string[], defLine0: number, endLine0: number): string | undefined {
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
      return clampDocSummary(rest.slice(0, closeIdx));
    }
    const firstSummary = clampDocSummary(rest);
    if (firstSummary !== undefined) {
      return firstSummary;
    }
    for (let j = lineIdx + 1; j <= limit; j++) {
      const cur = lines[j];
      const endPos = cur.indexOf(delim);
      if (endPos >= 0) {
        return clampDocSummary(cur.slice(0, endPos));
      }
      const candidate = clampDocSummary(cur);
      if (candidate !== undefined) {
        return candidate;
      }
    }
    return undefined;
  }
  // Single-line string literal docstring (`"Summary."` or `'Summary.'`)
  const singleMatch = /^(?:[rRbBuUfF]{0,2})(["'])((?:\\.|(?!\1).)+)\1\s*(?:#.*)?$/.exec(firstTrimmed);
  if (singleMatch !== null) {
    return clampDocSummary(singleMatch[2]);
  }
  return undefined;
}

function extractBlockDocSummary(
  lines: readonly string[],
  startIdx: number,
  limitExclusive: number,
  requireJsDoc: boolean,
): string | undefined {
  const firstLine = lines[startIdx].trim();
  if (requireJsDoc && !firstLine.startsWith("/**")) {
    return undefined;
  }
  const openLen = firstLine.startsWith("/**") ? 3 : 2;
  const afterOpen = firstLine.slice(openLen);
  const sameLineClose = afterOpen.indexOf("*/");
  if (sameLineClose >= 0) {
    return clampDocSummary(afterOpen.slice(0, sameLineClose).replace(/^\*+/, ""));
  }
  const firstCandidate = clampDocSummary(afterOpen.replace(/^\*+/, ""));
  if (firstCandidate !== undefined && !firstCandidate.startsWith("@")) {
    return firstCandidate;
  }
  let fallbackTag: string | undefined = firstCandidate;
  for (let i = startIdx + 1; i < limitExclusive; i++) {
    const raw = lines[i].trim();
    const closePos = raw.indexOf("*/");
    const segment = closePos >= 0 ? raw.slice(0, closePos) : raw;
    const stripped = segment.replace(/^\*\s?/, "").trim();
    if (stripped.length > 0) {
      if (!stripped.startsWith("@")) {
        return clampDocSummary(stripped);
      }
      if (fallbackTag === undefined) {
        fallbackTag = clampDocSummary(stripped);
      }
    }
    if (closePos >= 0) {
      break;
    }
  }
  return fallbackTag;
}

/** Extract the first non-empty summary line from contiguous C# `///` XML doc
 *  lines, converting `<see cref="X"/>` / `<seealso>` / `<paramref>` references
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
  let text = summaryMatch !== null ? summaryMatch[1] : body;
  text = text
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
    .replace(/<\/?para\b[^>]*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

  for (const line of text.split("\n")) {
    const candidate = clampDocSummary(line);
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return undefined;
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

/** Extract the first non-empty summary line of the attached doc comment for a
 *  declaration (including Python triple-quoted body docstrings and Rust/Go/TS/C#
 *  header comments across multi-line attributes/decorators). */
export function extractAttachedDocSummary(
  lines: readonly string[],
  defLine0: number,
  endLine0: number,
  languageId: string,
): string | undefined {
  if (defLine0 < 0 || defLine0 >= lines.length) {
    return undefined;
  }
  const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
  const lineComments = languageId === "python" ? ["#"] : [];

  if (languageId === "python") {
    const bodyDoc = extractPythonBodyDocstring(lines, defLine0, endLine0);
    if (bodyDoc !== undefined) {
      return bodyDoc;
    }
    const triviaStart0 = attachRunStart(getLine, defLine0, lineComments);
    for (let i = triviaStart0; i < defLine0; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("#")) {
        const text = trimmed.replace(/^#+\s*/, "").trim();
        if (text.length > 0 && !/^(?:type:|noqa\b|pyright:|pylint:|pragma:)/i.test(text)) {
          return clampDocSummary(text);
        }
      }
    }
    return undefined;
  }

  const triviaStart0 = attachRunStart(getLine, defLine0, lineComments);
  if (triviaStart0 >= defLine0) {
    return undefined;
  }

  if (languageId === "rust") {
    let i = triviaStart0;
    while (i < defLine0) {
      const trimmed = lines[i].trim();
      if (/^\/\/\/(?!\/)/.test(trimmed)) {
        const summary = clampDocSummary(trimmed.slice(3));
        if (summary !== undefined) {
          return summary;
        }
        i++;
        continue;
      }
      if (trimmed.startsWith("/**") && !trimmed.startsWith("/***")) {
        const summary = extractBlockDocSummary(lines, i, defLine0, true);
        if (summary !== undefined) {
          return summary;
        }
        while (i < defLine0 && !lines[i].includes("*/")) {
          i++;
        }
        i++;
        continue;
      }
      i++;
    }
    return undefined;
  }

  if (languageId === "go") {
    let i = triviaStart0;
    while (i < defLine0) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("//")) {
        if (!/^\/\/(?:go:|line\s|extern\s|\+build\b)/.test(trimmed)) {
          const summary = clampDocSummary(trimmed.slice(2));
          if (summary !== undefined) {
            return summary;
          }
        }
        i++;
        continue;
      }
      if (trimmed.startsWith("/*")) {
        const summary = extractBlockDocSummary(lines, i, defLine0, false);
        if (summary !== undefined) {
          return summary;
        }
        while (i < defLine0 && !lines[i].includes("*/")) {
          i++;
        }
        i++;
        continue;
      }
      i++;
    }
    return undefined;
  }

  if (isTsLike(languageId)) {
    let i = triviaStart0;
    while (i < defLine0) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("/**") && !trimmed.startsWith("/***")) {
        const summary = extractBlockDocSummary(lines, i, defLine0, true);
        if (summary !== undefined) {
          return summary;
        }
        while (i < defLine0 && !lines[i].includes("*/")) {
          i++;
        }
        i++;
        continue;
      }
      i++;
    }
    return undefined;
  }

  if (languageId === "csharp") {
    const xmlLines: string[] = [];
    for (let i = triviaStart0; i < defLine0; i++) {
      const trimmed = lines[i].trim();
      if (/^\/\/\/(?!\/)/.test(trimmed)) {
        xmlLines.push(lines[i]);
      }
    }
    return extractCSharpXmlDocSummary(xmlLines);
  }

  return undefined;
}

function collapseSignatureWhitespace(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",")
    .trim();
}

const RUST_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

function skipBlockComment(text: string, openIdx: number, nested: boolean): number {
  let depth = 1;
  let i = openIdx + 2;
  while (i < text.length && depth > 0) {
    if (nested && text[i] === "/" && text[i + 1] === "*") {
      depth++;
      i += 2;
      continue;
    }
    if (text[i] === "*" && text[i + 1] === "/") {
      depth--;
      i += 2;
      continue;
    }
    i++;
  }
  return i - 1;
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
  return /\bfor\b/.test(rawName) || /^(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+.*\bfor\b/.test(stripLeadingRustAttributes(headLine));
}

function rustImplTraitName(rawName: string): string | undefined {
  const cleaned = rawName.replace(/^impl\b/, "").trim();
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
  const docSuffix = sym.doc !== undefined ? `  // ${sym.doc}` : "";
  const out = [`${indent}L${sym.startLine}-L${sym.endLine}  ${sym.signature}${docSuffix}`];
  if (sym.children !== undefined) {
    for (const child of sym.children) {
      out.push(...renderOutlineSymbolLines(child, indentLevel + 1));
    }
  }
  return out;
}

function pruneToDepth(node: BuiltOutlineNode, currentDepth: number, maxDepth: number): OutlineSymbol {
  const base: OutlineSymbol = { ...node.sym };
  delete base.children;
  if (currentDepth < maxDepth && node.children.length > 0) {
    base.children = node.children.map((child) => pruneToDepth(child, currentDepth + 1, maxDepth));
  }
  return base;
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

  // Pre-scan Rust top-level declaration visibility so trait `impl` blocks can
  // recognize whether both the trait and target type are file-private.
  const rustTopExported = new Map<string, boolean>();
  if (params.languageId === "rust") {
    for (const rawItem of rawTop) {
      const node = parseRawSymbolNode(rawItem);
      if (node === undefined || /^impl\b/.test(node.name.trim())) {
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
      rustTopExported.set(node.name.trim(), isRustPubLine(lines[def0] ?? ""));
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

      if (isImportOrReexportNode(lines, defLine0, clampedStart0, params.languageId)) {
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
        ...(isInlineChild || csMultiLineHeader !== undefined ? { headLineOverride: headLine } : {}),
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
  if (params.exportedOnly) {
    built = filterExportedNodes(built);
  }

  const maxDepth = Number.isInteger(params.depth) && params.depth >= 1 ? params.depth : DEFAULT_OUTLINE_DEPTH;
  const allTopLevel = built.map((node) => pruneToDepth(node, 1, maxDepth));

  const budget = Number.isInteger(params.budget) && params.budget > 0 ? params.budget : 0;
  let symbols = allTopLevel;
  let truncated = false;
  let omittedCount = 0;

  if (budget > 0 && allTopLevel.length > 0) {
    const kept: OutlineSymbol[] = [];
    let usedChars = 0;
    for (const sym of allTopLevel) {
      const rendered = renderOutlineSymbolLines(sym, 1).join("\n");
      const nextChars = usedChars + rendered.length + (kept.length > 0 ? 1 : 0);
      if (Math.ceil(nextChars / 4) > budget) {
        break;
      }
      kept.push(sym);
      usedChars = nextChars;
    }
    if (kept.length < allTopLevel.length) {
      symbols = kept;
      truncated = true;
      omittedCount = allTopLevel.length - kept.length;
    }
  }

  return {
    status: "ok",
    result: {
      file: canonFile,
      languageId: params.languageId,
      totalLines,
      symbols,
      truncated,
      omittedCount,
    },
  };
}
