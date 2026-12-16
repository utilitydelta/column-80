/**
 * Pure, zero-LSP top-of-file import header extraction across the 5 CLI
 * languages (Rust, TypeScript/JavaScript, Go, Python, C#).
 *
 * Returns exact verbatim on-disk lines (CRLF normalized to `\n`) capped at
 * `MAX_IMPORT_LINES`, or `undefined` when the file has no top-of-file imports.
 */
import { splitNormalizedLines } from "./verbatimWindows";

export interface ImportsSlice {
  /** 1-based inclusive start line on disk. */
  startLine: number;
  /** 1-based inclusive end line on disk. */
  endLine: number;
  /** Verbatim on-disk lines `startLine..endLine` (CRLF normalized to `\n`). */
  text: string;
  /** Present and `true` only when top-of-file imports exceeded `MAX_IMPORT_LINES`. */
  truncated?: boolean;
}

export interface FileHeaderSlice {
  /** 1-based inclusive start line of the returned header slice. */
  startLine: number;
  /** 1-based inclusive end line of the returned header slice. */
  endLine: number;
  /** 1-based first non-blank line inside the file header region. */
  defLine: number;
  /** Full header line count (`1..preambleEnd1`) before `maxLines` slicing. */
  totalHeaderLines: number;
  /** Exact 1-based header bounds before `context` padding (set when `context > 0`). */
  symbolStartLine?: number;
  symbolEndLine?: number;
  /** True when `maxLines > 0` truncated the header region. */
  truncated: boolean;
  /** 1-based `targetLine1` when centered slicing omitted leading header lines. */
  anchoredLine?: number;
  /** Verbatim disk lines (`startLine..endLine`), normalized to `\n`. */
  text: string;
}

export interface ExtractFileHeaderOptions {
  maxLines?: number;
  context?: number;
}

/** One contiguous top-of-file import statement in 0-based line coordinates. */
export interface ImportStatementSpan {
  /** 0-based start line including any attached leading outer attributes. */
  startIdx: number;
  /** 0-based line of the import keyword (`use`/`import`/`from`/`using`/`extern`). */
  headIdx: number;
  /** 0-based inclusive end line of the statement. */
  endIdx: number;
  /** 0-based inclusive start column on `startIdx`. */
  startCol0?: number;
  /** 0-based inclusive end column on `endIdx`. */
  endCol0?: number;
}

export const MAX_IMPORT_LINES = 120;

interface LineRange0 {
  startIdx: number;
  endIdx: number;
}

const RUST_CHAR_LITERAL_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

function buildLineStarts(lines: readonly string[]): number[] {
  const starts = new Array<number>(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = offset;
    offset += lines[i].length + 1;
  }
  return starts;
}

function lineIndexAt(lineStarts: readonly number[], offset: number): number {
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

function makeStatementSpan(
  lineStarts: readonly number[],
  startPos: number,
  headPos: number,
  endPos: number,
): ImportStatementSpan {
  const startIdx = lineIndexAt(lineStarts, startPos);
  const headIdx = lineIndexAt(lineStarts, headPos);
  const endIdx = lineIndexAt(lineStarts, endPos);
  return {
    startIdx,
    headIdx,
    endIdx,
    startCol0: startPos - lineStarts[startIdx],
    endCol0: endPos - lineStarts[endIdx],
  };
}

function isIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function readWord(text: string, pos: number): { word: string; end: number } | undefined {
  if (!isIdentStart(text[pos])) {
    return undefined;
  }
  let end = pos + 1;
  while (end < text.length && isIdentPart(text[end])) {
    end += 1;
  }
  return { word: text.slice(pos, end), end };
}

function skipDoubleOrSingleString(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i += 1;
  }
  return text.length;
}

function skipCStyleBlockComment(text: string, start: number): number {
  const close = text.indexOf("*/", start + 2);
  return close < 0 ? text.length : close + 2;
}

function skipCStyleTrivia(text: string, start: number): number {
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
      i = skipCStyleBlockComment(text, i);
      continue;
    }
    break;
  }
  return i;
}

// ---------------------------------------------------------------------------
// Rust scanner
// ---------------------------------------------------------------------------

export function skipRustBlockComment(text: string, start: number): number {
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

function skipRustTrivia(text: string, start: number): number {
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
      i = skipDoubleOrSingleString(text, i);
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
  return depth === 0 ? i : -1;
}

export function skipRustAttribute(text: string, hashIdx: number, inner: boolean): number {
  if (text[hashIdx] !== "#") {
    return -1;
  }
  let i = skipRustTrivia(text, hashIdx + 1);
  if (inner) {
    if (text[i] !== "!") {
      return -1;
    }
    i = skipRustTrivia(text, i + 1);
  }
  if (text[i] !== "[") {
    return -1;
  }
  return skipRustDelimited(text, i, "[", "]");
}

function scanRustToSemicolon(text: string, start: number): number {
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
      i = skipDoubleOrSingleString(text, i);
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

function scanRustImports(
  text: string,
  lineStarts: readonly number[],
  statements?: ImportStatementSpan[],
): LineRange0 | undefined {
  let pos = 0;
  let pendingAttrStart: number | undefined;
  let firstPos: number | undefined;
  let lastEndPos: number | undefined;

  while (pos < text.length) {
    pos = skipRustTrivia(text, pos);
    if (pos >= text.length) {
      break;
    }

    if (text[pos] === "#") {
      const innerEnd = skipRustAttribute(text, pos, true);
      if (innerEnd > pos) {
        // Inner crate/module attributes (`#![...]`) precede item imports and
        // are not themselves import statements.
        pendingAttrStart = undefined;
        pos = innerEnd;
        continue;
      }
      const outerEnd = skipRustAttribute(text, pos, false);
      if (outerEnd > pos) {
        if (pendingAttrStart === undefined) {
          pendingAttrStart = pos;
        }
        pos = outerEnd;
        continue;
      }
      break;
    }

    const itemStartPos = pendingAttrStart ?? pos;
    let tok = readWord(text, pos);
    if (tok === undefined) {
      break;
    }

    if (tok.word === "pub") {
      let next = skipRustTrivia(text, tok.end);
      if (text[next] === "(") {
        const visEnd = skipRustDelimited(text, next, "(", ")");
        if (visEnd < 0) {
          break;
        }
        next = skipRustTrivia(text, visEnd);
      }
      tok = readWord(text, next);
      if (tok === undefined) {
        break;
      }
    }

    if (tok.word === "use") {
      const semi = scanRustToSemicolon(text, tok.end);
      if (semi < 0) {
        break;
      }
      if (firstPos === undefined) {
        firstPos = itemStartPos;
      }
      lastEndPos = semi;
      statements?.push(makeStatementSpan(lineStarts, itemStartPos, pos, semi));
      pendingAttrStart = undefined;
      pos = semi + 1;
      continue;
    }

    if (tok.word === "extern") {
      const afterExtern = skipRustTrivia(text, tok.end);
      const nextTok = readWord(text, afterExtern);
      if (nextTok !== undefined && nextTok.word === "crate") {
        const semi = scanRustToSemicolon(text, nextTok.end);
        if (semi < 0) {
          break;
        }
        if (firstPos === undefined) {
          firstPos = itemStartPos;
        }
        lastEndPos = semi;
        statements?.push(makeStatementSpan(lineStarts, itemStartPos, pos, semi));
        pendingAttrStart = undefined;
        pos = semi + 1;
        continue;
      }
      break;
    }

    break;
  }

  if (firstPos === undefined || lastEndPos === undefined) {
    return undefined;
  }
  return {
    startIdx: lineIndexAt(lineStarts, firstPos),
    endIdx: lineIndexAt(lineStarts, lastEndPos),
  };
}

// ---------------------------------------------------------------------------
// TypeScript / JavaScript scanner
// ---------------------------------------------------------------------------

function skipSameLineHorizTrivia(text: string, start: number): number {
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

function skipTsBalanced(text: string, openIdx: number, openCh: string, closeCh: string): number {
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
      i = skipCStyleBlockComment(text, i);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipDoubleOrSingleString(text, i);
      continue;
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

function consumeTsImportTail(text: string, afterSpecifier: number): { endPos: number; nextPos: number } {
  let endPos = afterSpecifier - 1;
  let pos = afterSpecifier;

  // Optional import attributes: `with { type: "json" }` / `assert { ... }`.
  const peek = skipCStyleTrivia(text, pos);
  const attrTok = readWord(text, peek);
  if (attrTok !== undefined && (attrTok.word === "with" || attrTok.word === "assert")) {
    const bracePos = skipCStyleTrivia(text, attrTok.end);
    if (text[bracePos] === "{") {
      const closed = skipTsBalanced(text, bracePos, "{", "}");
      if (closed > bracePos) {
        endPos = closed - 1;
        pos = closed;
      }
    }
  }

  // Optional terminating semicolon on the same line.
  const semiCheck = skipSameLineHorizTrivia(text, pos);
  if (text[semiCheck] === ";") {
    endPos = semiCheck;
    pos = semiCheck + 1;
  }
  return { endPos, nextPos: pos };
}

function scanTsImportEquals(text: string, eqPos: number): { endPos: number; nextPos: number } | undefined {
  let i = eqPos + 1;
  let parenDepth = 0;
  let lastNonWs = eqPos;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      const nextLine = nl < 0 ? text.length : nl + 1;
      if (
        parenDepth === 0 &&
        lastNonWs > eqPos &&
        text[lastNonWs] !== "." &&
        text[skipCStyleTrivia(text, nextLine)] !== "."
      ) {
        return { endPos: lastNonWs, nextPos: i };
      }
      i = nextLine;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipCStyleBlockComment(text, i);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = skipDoubleOrSingleString(text, i);
      lastNonWs = end - 1;
      i = end;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      lastNonWs = i;
      i += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      lastNonWs = i;
      i += 1;
      continue;
    }
    if (ch === ";" && parenDepth === 0) {
      return lastNonWs > eqPos ? { endPos: i, nextPos: i + 1 } : undefined;
    }
    if (ch === "\n") {
      if (
        parenDepth === 0 &&
        lastNonWs > eqPos &&
        text[lastNonWs] !== "." &&
        text[skipCStyleTrivia(text, i + 1)] !== "."
      ) {
        return { endPos: lastNonWs, nextPos: i + 1 };
      }
      i += 1;
      continue;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\r") {
      lastNonWs = i;
    }
    i += 1;
  }
  return lastNonWs > eqPos ? { endPos: lastNonWs, nextPos: i } : undefined;
}

function scanTsImports(
  text: string,
  lineStarts: readonly number[],
  statements?: ImportStatementSpan[],
): LineRange0 | undefined {
  let pos = 0;
  if (text.startsWith("#!")) {
    const nl = text.indexOf("\n");
    pos = nl < 0 ? text.length : nl + 1;
  }

  let firstPos: number | undefined;
  let lastEndPos: number | undefined;

  while (pos < text.length) {
    pos = skipCStyleTrivia(text, pos);
    if (pos >= text.length) {
      break;
    }

    // Leading directive prologues (`"use strict";`, `'use client'`, etc.) may
    // appear only before the first import statement.
    if (firstPos === undefined && (text[pos] === '"' || text[pos] === "'")) {
      const strEnd = skipDoubleOrSingleString(text, pos);
      let tail = skipSameLineHorizTrivia(text, strEnd);
      const hadSemi = text[tail] === ";";
      if (hadSemi) {
        tail = skipSameLineHorizTrivia(text, tail + 1);
      }
      if (
        hadSemi ||
        tail >= text.length ||
        text[tail] === "\n" ||
        (text[tail] === "/" && (text[tail + 1] === "/" || text[tail + 1] === "*"))
      ) {
        pos = tail;
        continue;
      }
      break;
    }

    const tok = readWord(text, pos);
    if (tok === undefined || tok.word !== "import") {
      break;
    }
    const stmtStartPos = pos;
    let cur = skipCStyleTrivia(text, tok.end);
    if (cur >= text.length) {
      break;
    }

    // Dynamic `import(...)` and `import.meta` are expressions, not declarations.
    if (text[cur] === "(" || text[cur] === ".") {
      break;
    }

    // Side-effect import: `import "./polyfill";`
    if (text[cur] === '"' || text[cur] === "'") {
      const strEnd = skipDoubleOrSingleString(text, cur);
      const { endPos, nextPos } = consumeTsImportTail(text, strEnd);
      if (firstPos === undefined) {
        firstPos = stmtStartPos;
      }
      lastEndPos = endPos;
      statements?.push(makeStatementSpan(lineStarts, stmtStartPos, stmtStartPos, endPos));
      pos = nextPos;
      continue;
    }

    // Standard `import ... from "..."` or TypeScript `import x = require(...)`.
    let braceDepth = 0;
    let matched: { endPos: number; nextPos: number } | undefined;
    while (cur < text.length) {
      cur = skipCStyleTrivia(text, cur);
      if (cur >= text.length) {
        break;
      }
      const ch = text[cur];
      if (ch === "{") {
        braceDepth += 1;
        cur += 1;
        continue;
      }
      if (ch === "}") {
        if (braceDepth === 0) {
          break;
        }
        braceDepth -= 1;
        cur += 1;
        continue;
      }
      if (braceDepth === 0 && ch === "=") {
        matched = scanTsImportEquals(text, cur);
        break;
      }
      if (braceDepth === 0 && ch === ";") {
        break;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        cur = skipDoubleOrSingleString(text, cur);
        continue;
      }
      const w = readWord(text, cur);
      if (w !== undefined) {
        if (braceDepth === 0 && w.word === "from") {
          const specPos = skipCStyleTrivia(text, w.end);
          if (text[specPos] === '"' || text[specPos] === "'") {
            const strEnd = skipDoubleOrSingleString(text, specPos);
            matched = consumeTsImportTail(text, strEnd);
            break;
          }
        }
        cur = w.end;
        continue;
      }
      cur += 1;
    }

    if (matched === undefined) {
      break;
    }
    if (firstPos === undefined) {
      firstPos = stmtStartPos;
    }
    lastEndPos = matched.endPos;
    statements?.push(makeStatementSpan(lineStarts, stmtStartPos, stmtStartPos, matched.endPos));
    pos = matched.nextPos;
  }

  if (firstPos === undefined || lastEndPos === undefined) {
    return undefined;
  }
  return {
    startIdx: lineIndexAt(lineStarts, firstPos),
    endIdx: lineIndexAt(lineStarts, lastEndPos),
  };
}

// ---------------------------------------------------------------------------
// Go scanner
// ---------------------------------------------------------------------------

function skipGoString(text: string, start: number): number {
  if (text[start] === "`") {
    const close = text.indexOf("`", start + 1);
    return close < 0 ? text.length : close + 1;
  }
  return skipDoubleOrSingleString(text, start);
}

function scanGoImports(
  text: string,
  lineStarts: readonly number[],
  statements?: ImportStatementSpan[],
): LineRange0 | undefined {
  let pos = skipCStyleTrivia(text, 0);
  let packageStartPos: number | undefined;
  let firstImportPos: number | undefined;
  let lastImportEndPos: number | undefined;

  const pkgTok = readWord(text, pos);
  if (pkgTok !== undefined && pkgTok.word === "package") {
    packageStartPos = pos;
    pos = skipCStyleTrivia(text, pkgTok.end);
    const pkgName = readWord(text, pos);
    if (pkgName === undefined) {
      return undefined;
    }
    pos = skipSameLineHorizTrivia(text, pkgName.end);
    if (text[pos] === ";") {
      pos += 1;
    }
  }

  while (pos < text.length) {
    pos = skipCStyleTrivia(text, pos);
    if (pos >= text.length) {
      break;
    }
    const tok = readWord(text, pos);
    if (tok === undefined || tok.word !== "import") {
      break;
    }
    const impStart = pos;
    let cur = skipCStyleTrivia(text, tok.end);
    if (cur >= text.length) {
      break;
    }

    if (text[cur] === "(") {
      let i = cur + 1;
      let closePos = -1;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "/" && text[i + 1] === "/") {
          const nl = text.indexOf("\n", i + 2);
          i = nl < 0 ? text.length : nl + 1;
          continue;
        }
        if (ch === "/" && text[i + 1] === "*") {
          i = skipCStyleBlockComment(text, i);
          continue;
        }
        if (ch === '"' || ch === "`") {
          i = skipGoString(text, i);
          continue;
        }
        if (ch === ")") {
          closePos = i;
          break;
        }
        i += 1;
      }
      if (closePos < 0) {
        break;
      }
      if (firstImportPos === undefined) {
        firstImportPos = impStart;
      }
      lastImportEndPos = closePos;
      statements?.push(makeStatementSpan(lineStarts, impStart, impStart, closePos));
      pos = closePos + 1;
      continue;
    }

    // Single-line import: optional `.` / `_` / identifier alias + quoted path.
    if (text[cur] === ".") {
      cur = skipCStyleTrivia(text, cur + 1);
    } else if (text[cur] !== '"' && text[cur] !== "`") {
      const alias = readWord(text, cur);
      if (alias === undefined) {
        break;
      }
      cur = skipCStyleTrivia(text, alias.end);
    }
    if (text[cur] !== '"' && text[cur] !== "`") {
      break;
    }
    const strEnd = skipGoString(text, cur);
    if (firstImportPos === undefined) {
      firstImportPos = impStart;
    }
    let endPos = strEnd - 1;
    let nextPos = skipSameLineHorizTrivia(text, strEnd);
    if (text[nextPos] === ";") {
      endPos = nextPos;
      nextPos += 1;
    }
    lastImportEndPos = endPos;
    statements?.push(makeStatementSpan(lineStarts, impStart, impStart, endPos));
    pos = nextPos;
  }

  if (lastImportEndPos === undefined) {
    return undefined;
  }
  const startPos = packageStartPos ?? firstImportPos!;
  return {
    startIdx: lineIndexAt(lineStarts, startPos),
    endIdx: lineIndexAt(lineStarts, lastImportEndPos),
  };
}

// ---------------------------------------------------------------------------
// Python scanner
// ---------------------------------------------------------------------------

function countPrecedingBackslashes(line: string, index: number): number {
  let count = 0;
  let k = index - 1;
  while (k >= 0 && line[k] === "\\") {
    count += 1;
    k -= 1;
  }
  return count;
}

function trySkipPythonDocstring(lines: readonly string[], startIdx: number): number {
  const firstLine = lines[startIdx];
  const m = /^(?:[rRbBuUfF]{0,2})("""|'''|"|')/.exec(firstLine);
  if (m === null) {
    return -1;
  }
  const delim = m[1];
  const isTriple = delim.length === 3;
  let lineIdx = startIdx;
  let col = m[0].length;

  while (lineIdx < lines.length) {
    const line = lines[lineIdx];
    while (col < line.length) {
      if (line.startsWith(delim, col) && countPrecedingBackslashes(line, col) % 2 === 0) {
        const rest = line.slice(col + delim.length).trim();
        if (rest === "" || rest.startsWith("#") || rest === ";" || /^;\s*#/.test(rest)) {
          return lineIdx + 1;
        }
        return -1;
      }
      col += 1;
    }
    if (!isTriple) {
      // Single-quoted string only continues across lines with trailing `\`.
      if (line.endsWith("\\") && countPrecedingBackslashes(line, line.length - 1) % 2 === 0) {
        lineIdx += 1;
        col = 0;
        continue;
      }
      return -1;
    }
    lineIdx += 1;
    col = 0;
  }
  return -1;
}

const PYTHON_IMPORT_HEAD_RE = /^(?:import(?:\s|\\)|from(?:\s|\.|\\))/;

function scanPythonImportStatementEnd(lines: readonly string[], startIdx: number): number {
  let lineIdx = startIdx;
  let parenDepth = 0;
  let expectImportAfterSemi = false;

  while (lineIdx < lines.length) {
    const line = lines[lineIdx];
    let i = 0;
    let inQuote: string | undefined;
    let codeEndBeforeComment = line.length;

    if (expectImportAfterSemi) {
      while (i < line.length && (line[i] === " " || line[i] === "\t")) {
        i += 1;
      }
      if (i >= line.length || line[i] === "#" || !PYTHON_IMPORT_HEAD_RE.test(line.slice(i))) {
        return -1;
      }
      expectImportAfterSemi = false;
    }

    while (i < line.length) {
      const ch = line[i];
      if (inQuote !== undefined) {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === inQuote) {
          inQuote = undefined;
        }
        i += 1;
        continue;
      }
      if (ch === "#") {
        codeEndBeforeComment = i;
        break;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        i += 1;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
      } else if (ch === ";" && parenDepth === 0) {
        // Only trailing semicolons or chained import statements are valid on
        // the same line; non-import statements stop scanning immediately.
        let j = i + 1;
        while (j < line.length && (line[j] === " " || line[j] === "\t")) {
          j += 1;
        }
        if (j >= line.length || line[j] === "#") {
          codeEndBeforeComment = i;
          break;
        }
        if (line[j] === "\\" && line.slice(j + 1).trim() === "") {
          expectImportAfterSemi = true;
          codeEndBeforeComment = j + 1;
          break;
        }
        if (!PYTHON_IMPORT_HEAD_RE.test(line.slice(j))) {
          return -1;
        }
        i = j;
        continue;
      }
      i += 1;
    }

    const codePart = line.slice(0, codeEndBeforeComment).trimEnd();
    const hasLineContinuation = codePart.endsWith("\\");
    if (parenDepth === 0 && !hasLineContinuation) {
      return lineIdx;
    }
    lineIdx += 1;
  }
  return expectImportAfterSemi ? -1 : Math.min(lineIdx, lines.length - 1);
}

function scanPythonImports(lines: readonly string[], statements?: ImportStatementSpan[]): LineRange0 | undefined {
  let i = 0;
  let seenDocstring = false;
  let firstIdx = -1;
  let lastEndIdx = -1;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }

    if (firstIdx === -1 && !seenDocstring) {
      const afterDoc = trySkipPythonDocstring(lines, i);
      if (afterDoc > i) {
        seenDocstring = true;
        i = afterDoc;
        continue;
      }
    }

    // Top-level imports start at column 0; indented imports inside blocks stop.
    if (/^\s/.test(line)) {
      break;
    }

    if (PYTHON_IMPORT_HEAD_RE.test(line)) {
      const endIdx = scanPythonImportStatementEnd(lines, i);
      if (endIdx < 0) {
        break;
      }
      if (firstIdx === -1) {
        firstIdx = i;
      }
      lastEndIdx = endIdx;
      statements?.push({
        startIdx: i,
        headIdx: i,
        endIdx,
        startCol0: 0,
        endCol0: Math.max(0, (lines[endIdx]?.length ?? 1) - 1),
      });
      i = endIdx + 1;
      continue;
    }

    break;
  }

  if (firstIdx < 0 || lastEndIdx < firstIdx) {
    return undefined;
  }
  return { startIdx: firstIdx, endIdx: lastEndIdx };
}

// ---------------------------------------------------------------------------
// C# scanner
// ---------------------------------------------------------------------------

interface CSharpBlockFrame {
  kind: "root" | "if" | "region";
  startPos: number;
  hasUsing: boolean;
  hasLeadingHeader: boolean;
  firstPos: number | undefined;
  lastEndPos: number | undefined;
  leadingHeaderStart: number | undefined;
  branchSplit: boolean;
}

function createCSharpFrame(kind: "root" | "if" | "region", startPos: number): CSharpBlockFrame {
  return {
    kind,
    startPos,
    hasUsing: false,
    hasLeadingHeader: false,
    firstPos: undefined,
    lastEndPos: undefined,
    leadingHeaderStart: undefined,
    branchSplit: false,
  };
}

function recordCSharpUsingSpan(frame: CSharpBlockFrame, startPos: number, endPos: number): void {
  frame.hasUsing = true;
  if (frame.branchSplit) {
    return;
  }
  if (frame.firstPos === undefined) {
    frame.firstPos =
      frame.leadingHeaderStart !== undefined && frame.leadingHeaderStart < startPos
        ? frame.leadingHeaderStart
        : startPos;
  }
  frame.lastEndPos = endPos;
}

function recordCSharpHeaderSpan(frame: CSharpBlockFrame, startPos: number, endPos: number): void {
  frame.hasLeadingHeader = true;
  if (frame.branchSplit) {
    return;
  }
  if (frame.leadingHeaderStart === undefined) {
    frame.leadingHeaderStart = startPos;
  }
  if (frame.hasUsing) {
    frame.lastEndPos = endPos;
  }
}

function readCSharpIdent(
  text: string,
  pos: number,
): { ident: string; escaped: boolean; end: number } | undefined {
  let i = pos;
  let escaped = false;
  if (text[i] === "@") {
    escaped = true;
    i += 1;
  }
  const ch = text[i];
  if (ch === undefined || !/[A-Za-z_]/.test(ch)) {
    return undefined;
  }
  let end = i + 1;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
    end += 1;
  }
  return { ident: text.slice(i, end), escaped, end };
}

function scanCSharpUsingRhsToSemi(text: string, start: number): number {
  let i = skipCStyleTrivia(text, start);
  let hasToken = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipCStyleBlockComment(text, i);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "{" || ch === "}") {
      return -1;
    }
    if (ch === ";") {
      return hasToken ? i : -1;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r" && ch !== "\f" && ch !== "\v") {
      hasToken = true;
    }
    i += 1;
  }
  return -1;
}

function skipCSharpTypeArgs(text: string, openIdx: number): number {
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
      i = skipCStyleBlockComment(text, i);
      continue;
    }
    if (ch === "{" || ch === "}" || ch === ";" || ch === "=" || ch === '"' || ch === "'") {
      return -1;
    }
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      depth -= 1;
    }
    i += 1;
  }
  return depth === 0 ? i : -1;
}

/** Validate a C# `using` directive (`[global] using [static] <ns-or-type>;`
 *  or `[global] using [unsafe] <single-alias> = <type>;`) and return the index
 *  of its terminating `;`, rejecting C# 8+ top-level `using` local declarations
 *  and `using (...)` / `using await`. */
function scanCSharpUsingEnd(text: string, afterUsing: number): number {
  let cur = skipCStyleTrivia(text, afterUsing);
  if (cur >= text.length || text[cur] === "(") {
    return -1;
  }

  const first = readCSharpIdent(text, cur);
  if (first === undefined || (!first.escaped && first.ident === "await")) {
    return -1;
  }

  if (!first.escaped && first.ident === "unsafe") {
    const aliasPos = skipCStyleTrivia(text, first.end);
    const alias = readCSharpIdent(text, aliasPos);
    if (alias === undefined) {
      return -1;
    }
    const eqPos = skipCStyleTrivia(text, alias.end);
    if (text[eqPos] !== "=" || text[eqPos + 1] === "=" || text[eqPos + 1] === ">") {
      return -1;
    }
    return scanCSharpUsingRhsToSemi(text, eqPos + 1);
  }

  const afterFirst = skipCStyleTrivia(text, first.end);
  if (text[afterFirst] === "=" && text[afterFirst + 1] !== "=" && text[afterFirst + 1] !== ">") {
    if (!first.escaped && first.ident === "static") {
      return -1;
    }
    return scanCSharpUsingRhsToSemi(text, afterFirst + 1);
  }

  let isStatic = false;
  if (!first.escaped && first.ident === "static") {
    isStatic = true;
    const segPos = skipCStyleTrivia(text, first.end);
    const seg = readCSharpIdent(text, segPos);
    if (seg === undefined) {
      return -1;
    }
    cur = seg.end;
  } else {
    cur = first.end;
  }

  let allowAliasQualifier = true;
  while (cur < text.length) {
    cur = skipCStyleTrivia(text, cur);
    if (cur >= text.length) {
      return -1;
    }
    const ch = text[cur];
    if (ch === ";") {
      return cur;
    }
    if (ch === "<") {
      if (!isStatic) {
        return -1;
      }
      const closed = skipCSharpTypeArgs(text, cur);
      if (closed < 0) {
        return -1;
      }
      allowAliasQualifier = false;
      cur = closed;
      continue;
    }
    if (ch === ".") {
      allowAliasQualifier = false;
      const segPos = skipCStyleTrivia(text, cur + 1);
      const seg = readCSharpIdent(text, segPos);
      if (seg === undefined) {
        return -1;
      }
      cur = seg.end;
      continue;
    }
    if (ch === ":" && text[cur + 1] === ":" && allowAliasQualifier) {
      allowAliasQualifier = false;
      const segPos = skipCStyleTrivia(text, cur + 2);
      const seg = readCSharpIdent(text, segPos);
      if (seg === undefined) {
        return -1;
      }
      cur = seg.end;
      continue;
    }
    return -1;
  }
  return -1;
}

function scanCSharpImports(
  text: string,
  lineStarts: readonly number[],
  statements?: ImportStatementSpan[],
): LineRange0 | undefined {
  let pos = 0;
  // Per-block preprocessor stack starting at a synthetic root frame: statements
  // mutate only the active frame, and an `#if`/`#region` block commits its full
  // balanced `[start..end]` span into its parent only when cleanly closed.
  const frames: CSharpBlockFrame[] = [createCSharpFrame("root", 0)];

  while (pos < text.length) {
    pos = skipCStyleTrivia(text, pos);
    if (pos >= text.length) {
      break;
    }

    // Preprocessor directives (`#nullable`, `#pragma`, `#region`, `#if`, etc.)
    if (text[pos] === "#") {
      const lineEnd = text.indexOf("\n", pos + 1);
      const endOfLine = lineEnd < 0 ? text.length : lineEnd;
      let dirPos = pos + 1;
      while (dirPos < endOfLine && (text[dirPos] === " " || text[dirPos] === "\t")) {
        dirPos += 1;
      }
      const dirTok = readCSharpIdent(text, dirPos);
      const directive = dirTok !== undefined && !dirTok.escaped ? dirTok.ident : undefined;
      const top = frames[frames.length - 1];
      if (directive === "if") {
        frames.push(createCSharpFrame("if", pos));
      } else if (directive === "region") {
        frames.push(createCSharpFrame("region", pos));
      } else if (directive === "else" || directive === "elif") {
        if (top.kind !== "if") {
          break;
        }
        // Once an earlier branch already recorded imports, freeze the unclosed
        // fallback span inside that branch so aborting before `#endif` never
        // emits an orphan `#else`/`#elif`; if no imports were seen yet, drop
        // any earlier-branch leading header so a later branch stays isolated.
        if (top.firstPos !== undefined) {
          top.branchSplit = true;
        } else {
          top.leadingHeaderStart = undefined;
        }
      } else if (directive === "endif" || directive === "endregion") {
        const expectedKind = directive === "endif" ? "if" : "region";
        if (top.kind !== expectedKind) {
          break;
        }
        frames.pop();
        const parent = frames[frames.length - 1];
        if (top.hasUsing) {
          recordCSharpUsingSpan(parent, top.startPos, endOfLine - 1);
        } else if (top.hasLeadingHeader) {
          recordCSharpHeaderSpan(parent, top.startPos, endOfLine - 1);
        }
      }
      pos = lineEnd < 0 ? text.length : lineEnd + 1;
      continue;
    }

    const stmtStart = pos;
    const top = frames[frames.length - 1];
    let tok = readCSharpIdent(text, pos);
    if (tok === undefined || tok.escaped) {
      break;
    }

    if (tok.ident === "extern") {
      const afterExtern = skipCStyleTrivia(text, tok.end);
      const aliasKw = readCSharpIdent(text, afterExtern);
      if (aliasKw === undefined || aliasKw.escaped || aliasKw.ident !== "alias") {
        break;
      }
      const afterAlias = skipCStyleTrivia(text, aliasKw.end);
      const aliasName = readCSharpIdent(text, afterAlias);
      if (aliasName === undefined) {
        break;
      }
      const semiPos = skipCStyleTrivia(text, aliasName.end);
      if (text[semiPos] !== ";") {
        break;
      }
      recordCSharpHeaderSpan(top, stmtStart, semiPos);
      pos = semiPos + 1;
      continue;
    }

    if (tok.ident === "global") {
      const afterGlobal = skipCStyleTrivia(text, tok.end);
      const nextTok = readCSharpIdent(text, afterGlobal);
      if (nextTok === undefined || nextTok.escaped || nextTok.ident !== "using") {
        break;
      }
      tok = nextTok;
    }

    if (tok.ident === "using") {
      const semi = scanCSharpUsingEnd(text, tok.end);
      if (semi < 0) {
        break;
      }
      recordCSharpUsingSpan(top, stmtStart, semi);
      statements?.push(makeStatementSpan(lineStarts, stmtStart, stmtStart, semi));
      pos = semi + 1;
      continue;
    }

    if (tok.ident === "namespace") {
      let cur = skipCStyleTrivia(text, tok.end);
      const firstSeg = readCSharpIdent(text, cur);
      if (firstSeg === undefined) {
        break;
      }
      cur = firstSeg.end;
      let semiPos = -1;
      while (cur < text.length) {
        cur = skipCStyleTrivia(text, cur);
        if (cur >= text.length) {
          break;
        }
        const ch = text[cur];
        if (ch === ";") {
          semiPos = cur;
          break;
        }
        if (ch === ".") {
          cur = skipCStyleTrivia(text, cur + 1);
          const seg = readCSharpIdent(text, cur);
          if (seg === undefined) {
            break;
          }
          cur = seg.end;
          continue;
        }
        break;
      }
      // Block-scoped `namespace Foo {` ends the top-of-file import header.
      if (semiPos < 0) {
        break;
      }
      recordCSharpHeaderSpan(top, stmtStart, semiPos);
      pos = semiPos + 1;
      continue;
    }

    break;
  }

  for (const frame of frames) {
    if (frame.hasUsing && frame.firstPos !== undefined && frame.lastEndPos !== undefined) {
      return {
        startIdx: lineIndexAt(lineStarts, frame.firstPos),
        endIdx: lineIndexAt(lineStarts, frame.lastEndPos),
      };
    }
  }
  return undefined;
}

/**
 * Extract individual contiguous top-of-file import statements in source order
 * (0-based line spans). Returns `[]` when the file has no top-of-file imports
 * or the language is unsupported.
 */
export function extractFileImportStatements(fileText: string, languageId: string): ImportStatementSpan[] {
  const lines = splitNormalizedLines(fileText);
  if (lines.length === 0) {
    return [];
  }
  const statements: ImportStatementSpan[] = [];
  switch (languageId) {
    case "rust": {
      const text = lines.join("\n");
      scanRustImports(text, buildLineStarts(lines), statements);
      break;
    }
    case "typescript":
    case "javascript":
    case "typescriptreact":
    case "javascriptreact": {
      const text = lines.join("\n");
      scanTsImports(text, buildLineStarts(lines), statements);
      break;
    }
    case "go": {
      const text = lines.join("\n");
      scanGoImports(text, buildLineStarts(lines), statements);
      break;
    }
    case "python": {
      scanPythonImports(lines, statements);
      break;
    }
    case "csharp": {
      const text = lines.join("\n");
      scanCSharpImports(text, buildLineStarts(lines), statements);
      break;
    }
    default:
      return [];
  }
  return statements;
}

/**
 * Extract the top-of-file import/use block verbatim for `languageId`, capped at
 * `MAX_IMPORT_LINES`. Returns `undefined` when the file has no top-of-file
 * imports or the language is unsupported.
 */
export function extractFileImports(fileText: string, languageId: string): ImportsSlice | undefined {
  const lines = splitNormalizedLines(fileText);
  if (lines.length === 0) {
    return undefined;
  }

  let range: LineRange0 | undefined;
  switch (languageId) {
    case "rust": {
      const text = lines.join("\n");
      range = scanRustImports(text, buildLineStarts(lines));
      break;
    }
    case "typescript":
    case "javascript":
    case "typescriptreact":
    case "javascriptreact": {
      const text = lines.join("\n");
      range = scanTsImports(text, buildLineStarts(lines));
      break;
    }
    case "go": {
      const text = lines.join("\n");
      range = scanGoImports(text, buildLineStarts(lines));
      break;
    }
    case "python": {
      range = scanPythonImports(lines);
      break;
    }
    case "csharp": {
      const text = lines.join("\n");
      range = scanCSharpImports(text, buildLineStarts(lines));
      break;
    }
    default:
      return undefined;
  }

  if (range === undefined || range.startIdx < 0 || range.endIdx < range.startIdx || range.endIdx >= lines.length) {
    return undefined;
  }

  const totalLines = range.endIdx - range.startIdx + 1;
  if (totalLines > MAX_IMPORT_LINES) {
    const cappedEndIdx = range.startIdx + MAX_IMPORT_LINES - 1;
    return {
      startLine: range.startIdx + 1,
      endLine: cappedEndIdx + 1,
      text: lines.slice(range.startIdx, cappedEndIdx + 1).join("\n"),
      truncated: true,
    };
  }

  return {
    startLine: range.startIdx + 1,
    endLine: range.endIdx + 1,
    text: lines.slice(range.startIdx, range.endIdx + 1).join("\n"),
  };
}

// ---------------------------------------------------------------------------
// Top-of-file header region scanners
// ---------------------------------------------------------------------------

/** Scan leading non-doc banner comments at line 1 when a file has no explicit
 *  header items (`use`/`import`/`package`/etc.): returns the 0-based inclusive
 *  end line of the leading comment block ONLY when it reaches EOF or is
 *  separated by at least one blank line from the first declaration/doc/attr. */
function scanLeadingCStyleBannerEnd(
  text: string,
  lineStarts: readonly number[],
  nestedBlockComments: boolean,
  allowBlankSeparatedFileJsdoc = false,
): number | undefined {
  let i = 0;
  let blockEndPos = -1;
  while (i < text.length) {
    const start = i;
    while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\r")) {
      i += 1;
    }
    if (i < text.length && text[i] === "\n") {
      if (blockEndPos >= 0) {
        return lineIndexAt(lineStarts, blockEndPos);
      }
      i += 1;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "/") {
      // Outer doc comment (`///`, not `////`) belongs to the declaration below.
      if (text[i + 2] === "/" && text[i + 3] !== "/") {
        return undefined;
      }
      const nl = text.indexOf("\n", i + 2);
      blockEndPos = nl < 0 ? text.length - 1 : nl - 1;
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      // Outer doc block comment (`/**`, not `/***` or `/**/`) belongs to the
      // declaration below in Rust (where outer docs attach across blank lines),
      // while TS/JS/Go/C# accept blank-line-or-EOF-separated file headers.
      const isOuterBlockDoc = text[i + 2] === "*" && text[i + 3] !== "*" && text[i + 3] !== "/";
      const end = nestedBlockComments ? skipRustBlockComment(text, i) : skipCStyleBlockComment(text, i);
      if (isOuterBlockDoc && !allowBlankSeparatedFileJsdoc) {
        return undefined;
      }
      blockEndPos = Math.max(start, end - 1);
      i = end;
      while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\r")) {
        i += 1;
      }
      if (i < text.length && text[i] === "\n") {
        i += 1;
      }
      continue;
    }
    // Reached code/attribute without a separating blank line -> comments attach below.
    return undefined;
  }
  return blockEndPos >= 0 ? lineIndexAt(lineStarts, blockEndPos) : undefined;
}

function scanRustHeaderEnd(text: string, lineStarts: readonly number[]): number | undefined {
  let pos = 0;
  let pendingOuterAttr = false;
  let lastEndPos = -1;

  const advanceTriviaTrackingInnerDocs = (start: number): number => {
    let i = start;
    while (i < text.length) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
        i += 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "/") {
        const nl = text.indexOf("\n", i + 2);
        const endPos = nl < 0 ? text.length - 1 : nl - 1;
        if (!pendingOuterAttr && text[i + 2] === "!") {
          lastEndPos = Math.max(lastEndPos, endPos);
        }
        i = nl < 0 ? text.length : nl + 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        const isInnerBlockDoc = text[i + 2] === "!" && text[i + 3] !== "/";
        const end = skipRustBlockComment(text, i);
        if (!pendingOuterAttr && isInnerBlockDoc && end > i) {
          lastEndPos = Math.max(lastEndPos, end - 1);
        }
        i = end;
        continue;
      }
      break;
    }
    return i;
  };

  while (pos < text.length) {
    pos = advanceTriviaTrackingInnerDocs(pos);
    if (pos >= text.length) {
      break;
    }

    if (text[pos] === "#") {
      const innerEnd = skipRustAttribute(text, pos, true);
      if (innerEnd > pos) {
        pendingOuterAttr = false;
        lastEndPos = Math.max(lastEndPos, innerEnd - 1);
        pos = innerEnd;
        continue;
      }
      const outerEnd = skipRustAttribute(text, pos, false);
      if (outerEnd > pos) {
        pendingOuterAttr = true;
        pos = outerEnd;
        continue;
      }
      break;
    }

    let tok = readWord(text, pos);
    if (tok === undefined) {
      break;
    }

    if (tok.word === "pub") {
      let next = skipRustTrivia(text, tok.end);
      if (text[next] === "(") {
        const visEnd = skipRustDelimited(text, next, "(", ")");
        if (visEnd < 0) {
          break;
        }
        next = skipRustTrivia(text, visEnd);
      }
      tok = readWord(text, next);
      if (tok === undefined) {
        break;
      }
    }

    if (tok.word === "use") {
      const semi = scanRustToSemicolon(text, tok.end);
      if (semi < 0) {
        break;
      }
      lastEndPos = semi;
      pendingOuterAttr = false;
      pos = semi + 1;
      continue;
    }

    if (tok.word === "extern") {
      const afterExtern = skipRustTrivia(text, tok.end);
      const nextTok = readWord(text, afterExtern);
      if (nextTok !== undefined && nextTok.word === "crate") {
        const semi = scanRustToSemicolon(text, nextTok.end);
        if (semi < 0) {
          break;
        }
        lastEndPos = semi;
        pendingOuterAttr = false;
        pos = semi + 1;
        continue;
      }
      break;
    }

    // External module declaration `mod foo;` (never inline `mod foo { ... }`).
    if (tok.word === "mod") {
      let cur = skipRustTrivia(text, tok.end);
      if (text[cur] === "r" && text[cur + 1] === "#") {
        cur += 2;
      }
      const modName = readWord(text, cur);
      if (modName === undefined) {
        break;
      }
      const afterName = skipRustTrivia(text, modName.end);
      if (text[afterName] === ";") {
        lastEndPos = afterName;
        pendingOuterAttr = false;
        pos = afterName + 1;
        continue;
      }
      break;
    }

    break;
  }

  if (lastEndPos >= 0) {
    return lineIndexAt(lineStarts, lastEndPos);
  }
  return scanLeadingCStyleBannerEnd(text, lineStarts, true);
}

function tryConsumeTsExportFrom(text: string, exportEnd: number): { endPos: number; nextPos: number } | undefined {
  let cur = skipCStyleTrivia(text, exportEnd);
  if (cur >= text.length) {
    return undefined;
  }
  const maybeType = readWord(text, cur);
  if (maybeType !== undefined && maybeType.word === "type") {
    const afterType = skipCStyleTrivia(text, maybeType.end);
    if (text[afterType] === "*" || text[afterType] === "{") {
      cur = afterType;
    } else {
      return undefined;
    }
  }
  if (text[cur] === "*") {
    cur = skipCStyleTrivia(text, cur + 1);
    const maybeAs = readWord(text, cur);
    if (maybeAs !== undefined && maybeAs.word === "as") {
      cur = skipCStyleTrivia(text, maybeAs.end);
      const alias = readWord(text, cur);
      if (alias === undefined) {
        return undefined;
      }
      cur = skipCStyleTrivia(text, alias.end);
    }
  } else if (text[cur] === "{") {
    const closeBrace = skipTsBalanced(text, cur, "{", "}");
    if (closeBrace < 0) {
      return undefined;
    }
    cur = skipCStyleTrivia(text, closeBrace);
  } else {
    return undefined;
  }
  const fromTok = readWord(text, cur);
  if (fromTok === undefined || fromTok.word !== "from") {
    return undefined;
  }
  const specPos = skipCStyleTrivia(text, fromTok.end);
  if (text[specPos] !== '"' && text[specPos] !== "'") {
    return undefined;
  }
  const strEnd = skipDoubleOrSingleString(text, specPos);
  return consumeTsImportTail(text, strEnd);
}

const TS_TRIPLE_SLASH_DIRECTIVE_RE = /^\/\/\/\s*<(?:reference(?:\s|>|\/)|amd-[A-Za-z-]+)/;

function isAtLineStart(text: string, pos: number): boolean {
  for (let i = pos - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === "\n") {
      return true;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\r") {
      return false;
    }
  }
  return true;
}

function skipTsHeaderTrivia(text: string, start: number): { pos: number; lastDirectiveEndPos: number } {
  let i = start;
  let lastDirectiveEndPos = -1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      const lineEnd = nl < 0 ? text.length : nl;
      if (text[i + 2] === "/" && isAtLineStart(text, i)) {
        const commentLine = text.slice(i, lineEnd);
        if (TS_TRIPLE_SLASH_DIRECTIVE_RE.test(commentLine)) {
          lastDirectiveEndPos = Math.max(i, lineEnd - 1);
        }
      }
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipCStyleBlockComment(text, i);
      continue;
    }
    break;
  }
  return { pos: i, lastDirectiveEndPos };
}

function scanTsHeaderEnd(text: string, lineStarts: readonly number[]): number | undefined {
  let pos = 0;
  let lastEndPos = -1;
  let seenNonDirective = false;

  if (text.startsWith("#!")) {
    const nl = text.indexOf("\n");
    lastEndPos = nl < 0 ? text.length - 1 : nl - 1;
    pos = nl < 0 ? text.length : nl + 1;
  }

  while (pos < text.length) {
    const trivia = skipTsHeaderTrivia(text, pos);
    if (trivia.lastDirectiveEndPos >= 0) {
      lastEndPos = trivia.lastDirectiveEndPos;
    }
    pos = trivia.pos;
    if (pos >= text.length) {
      break;
    }

    if (!seenNonDirective && (text[pos] === '"' || text[pos] === "'")) {
      const strEnd = skipDoubleOrSingleString(text, pos);
      let tail = skipSameLineHorizTrivia(text, strEnd);
      const hadSemi = text[tail] === ";";
      const endPos = hadSemi ? tail : strEnd - 1;
      if (hadSemi) {
        tail = skipSameLineHorizTrivia(text, tail + 1);
      }
      if (
        hadSemi ||
        tail >= text.length ||
        text[tail] === "\n" ||
        (text[tail] === "/" && (text[tail + 1] === "/" || text[tail + 1] === "*"))
      ) {
        lastEndPos = endPos;
        pos = tail;
        continue;
      }
      break;
    }

    const tok = readWord(text, pos);
    if (tok === undefined) {
      break;
    }

    if (tok.word === "import") {
      let cur = skipCStyleTrivia(text, tok.end);
      if (cur >= text.length || text[cur] === "(" || text[cur] === ".") {
        break;
      }
      if (text[cur] === '"' || text[cur] === "'") {
        const strEnd = skipDoubleOrSingleString(text, cur);
        const { endPos, nextPos } = consumeTsImportTail(text, strEnd);
        seenNonDirective = true;
        lastEndPos = endPos;
        pos = nextPos;
        continue;
      }
      let braceDepth = 0;
      let matched: { endPos: number; nextPos: number } | undefined;
      while (cur < text.length) {
        cur = skipCStyleTrivia(text, cur);
        if (cur >= text.length) {
          break;
        }
        const ch = text[cur];
        if (ch === "{") {
          braceDepth += 1;
          cur += 1;
          continue;
        }
        if (ch === "}") {
          if (braceDepth === 0) {
            break;
          }
          braceDepth -= 1;
          cur += 1;
          continue;
        }
        if (braceDepth === 0 && ch === "=") {
          matched = scanTsImportEquals(text, cur);
          break;
        }
        if (braceDepth === 0 && ch === ";") {
          break;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          cur = skipDoubleOrSingleString(text, cur);
          continue;
        }
        const w = readWord(text, cur);
        if (w !== undefined) {
          if (braceDepth === 0 && w.word === "from") {
            const specPos = skipCStyleTrivia(text, w.end);
            if (text[specPos] === '"' || text[specPos] === "'") {
              const strEnd = skipDoubleOrSingleString(text, specPos);
              matched = consumeTsImportTail(text, strEnd);
              break;
            }
          }
          cur = w.end;
          continue;
        }
        cur += 1;
      }
      if (matched === undefined) {
        break;
      }
      seenNonDirective = true;
      lastEndPos = matched.endPos;
      pos = matched.nextPos;
      continue;
    }

    if (tok.word === "export") {
      const matched = tryConsumeTsExportFrom(text, tok.end);
      if (matched === undefined) {
        break;
      }
      seenNonDirective = true;
      lastEndPos = matched.endPos;
      pos = matched.nextPos;
      continue;
    }

    break;
  }

  if (lastEndPos >= 0) {
    return lineIndexAt(lineStarts, lastEndPos);
  }
  return scanLeadingCStyleBannerEnd(text, lineStarts, false, true);
}

function scanGoHeaderEnd(text: string, lineStarts: readonly number[]): number | undefined {
  let pos = 0;
  let lastEndPos = -1;

  while (pos < text.length) {
    const ch = text[pos];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      pos += 1;
      continue;
    }
    if (ch === "/" && text[pos + 1] === "/") {
      const nl = text.indexOf("\n", pos + 2);
      const endPos = nl < 0 ? text.length - 1 : nl - 1;
      const lineText = text.slice(pos, endPos + 1);
      if (/^\/\/(?:go:build|\s*\+build)\b/.test(lineText)) {
        lastEndPos = endPos;
      }
      pos = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[pos + 1] === "*") {
      pos = skipCStyleBlockComment(text, pos);
      continue;
    }
    break;
  }

  const pkgTok = readWord(text, pos);
  if (pkgTok !== undefined && pkgTok.word === "package") {
    pos = skipCStyleTrivia(text, pkgTok.end);
    const pkgName = readWord(text, pos);
    if (pkgName !== undefined) {
      let endPos = pkgName.end - 1;
      let nextPos = skipSameLineHorizTrivia(text, pkgName.end);
      if (text[nextPos] === ";") {
        endPos = nextPos;
        nextPos += 1;
      }
      lastEndPos = endPos;
      pos = nextPos;
    }
  }

  while (pos < text.length) {
    pos = skipCStyleTrivia(text, pos);
    if (pos >= text.length) {
      break;
    }
    const tok = readWord(text, pos);
    if (tok === undefined || tok.word !== "import") {
      break;
    }
    let cur = skipCStyleTrivia(text, tok.end);
    if (cur >= text.length) {
      break;
    }
    if (text[cur] === "(") {
      let i = cur + 1;
      let closePos = -1;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "/" && text[i + 1] === "/") {
          const nl = text.indexOf("\n", i + 2);
          i = nl < 0 ? text.length : nl + 1;
          continue;
        }
        if (ch === "/" && text[i + 1] === "*") {
          i = skipCStyleBlockComment(text, i);
          continue;
        }
        if (ch === '"' || ch === "`") {
          i = skipGoString(text, i);
          continue;
        }
        if (ch === ")") {
          closePos = i;
          break;
        }
        i += 1;
      }
      if (closePos < 0) {
        break;
      }
      lastEndPos = closePos;
      pos = closePos + 1;
      continue;
    }

    if (text[cur] === ".") {
      cur = skipCStyleTrivia(text, cur + 1);
    } else if (text[cur] !== '"' && text[cur] !== "`") {
      const alias = readWord(text, cur);
      if (alias === undefined) {
        break;
      }
      cur = skipCStyleTrivia(text, alias.end);
    }
    if (text[cur] !== '"' && text[cur] !== "`") {
      break;
    }
    const strEnd = skipGoString(text, cur);
    let endPos = strEnd - 1;
    let nextPos = skipSameLineHorizTrivia(text, strEnd);
    if (text[nextPos] === ";") {
      endPos = nextPos;
      nextPos += 1;
    }
    lastEndPos = endPos;
    pos = nextPos;
  }

  if (lastEndPos >= 0) {
    return lineIndexAt(lineStarts, lastEndPos);
  }
  return scanLeadingCStyleBannerEnd(text, lineStarts, false, true);
}

function scanLeadingPythonBannerEnd(lines: readonly string[]): number | undefined {
  let blockEndIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "") {
      if (blockEndIdx >= 0) {
        return blockEndIdx;
      }
      continue;
    }
    if (trimmed.startsWith("#")) {
      blockEndIdx = i;
      continue;
    }
    return undefined;
  }
  return blockEndIdx >= 0 ? blockEndIdx : undefined;
}

function scanPythonHeaderEnd(lines: readonly string[]): number | undefined {
  let i = 0;
  let seenDocstring = false;
  let seenImport = false;
  let lastEndIdx = -1;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "") {
      i += 1;
      continue;
    }
    if (trimmed.startsWith("#")) {
      if (i === 0 && trimmed.startsWith("#!")) {
        lastEndIdx = i;
      } else if (i <= 1 && /^#.*coding[:=]\s*[-\w.]+/.test(trimmed)) {
        lastEndIdx = i;
      }
      i += 1;
      continue;
    }

    if (!seenImport && !seenDocstring) {
      const afterDoc = trySkipPythonDocstring(lines, i);
      if (afterDoc > i) {
        seenDocstring = true;
        lastEndIdx = afterDoc - 1;
        i = afterDoc;
        continue;
      }
    }

    if (/^\s/.test(line)) {
      break;
    }

    if (PYTHON_IMPORT_HEAD_RE.test(line)) {
      const endIdx = scanPythonImportStatementEnd(lines, i);
      if (endIdx < 0) {
        break;
      }
      seenImport = true;
      lastEndIdx = endIdx;
      i = endIdx + 1;
      continue;
    }

    break;
  }

  if (!seenImport && !seenDocstring) {
    const bannerEnd = scanLeadingPythonBannerEnd(lines);
    if (bannerEnd !== undefined) {
      lastEndIdx = Math.max(lastEndIdx, bannerEnd);
    }
  }

  if (lastEndIdx >= 0) {
    return lastEndIdx;
  }
  return undefined;
}

function skipCSharpGlobalAttribute(text: string, openIdx: number): number {
  if (text[openIdx] !== "[") {
    return -1;
  }
  let cur = skipCStyleTrivia(text, openIdx + 1);
  const target = readCSharpIdent(text, cur);
  if (target === undefined || target.escaped || (target.ident !== "assembly" && target.ident !== "module")) {
    return -1;
  }
  cur = skipCStyleTrivia(text, target.end);
  if (text[cur] !== ":") {
    return -1;
  }
  let depth = 1;
  let i = cur + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipCStyleBlockComment(text, i);
      continue;
    }
    if (ch === "@" && text[i + 1] === '"') {
      i += 2;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipDoubleOrSingleString(text, i);
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function scanCSharpHeaderEnd(text: string, lineStarts: readonly number[]): number | undefined {
  let pos = 0;
  let lastEndPos = -1;
  let blockDepth = 0;

  while (pos < text.length) {
    pos = skipCStyleTrivia(text, pos);
    if (pos >= text.length) {
      break;
    }

    if (text[pos] === "#") {
      const lineEnd = text.indexOf("\n", pos + 1);
      const endOfLine = lineEnd < 0 ? text.length : lineEnd;
      let dirPos = pos + 1;
      while (dirPos < endOfLine && (text[dirPos] === " " || text[dirPos] === "\t")) {
        dirPos += 1;
      }
      const dirTok = readCSharpIdent(text, dirPos);
      const directive = dirTok !== undefined && !dirTok.escaped ? dirTok.ident : undefined;
      if (directive === "if" || directive === "region") {
        blockDepth += 1;
      } else if (directive === "endif" || directive === "endregion") {
        if (blockDepth <= 0) {
          break;
        }
        blockDepth -= 1;
        if (blockDepth === 0) {
          lastEndPos = endOfLine - 1;
        }
      } else if (directive === "else" || directive === "elif") {
        if (blockDepth <= 0) {
          break;
        }
      } else if (blockDepth === 0) {
        lastEndPos = endOfLine - 1;
      }
      pos = lineEnd < 0 ? text.length : lineEnd + 1;
      continue;
    }

    if (text[pos] === "[") {
      const closeBracket = skipCSharpGlobalAttribute(text, pos);
      if (closeBracket < 0) {
        break;
      }
      if (blockDepth === 0) {
        lastEndPos = closeBracket;
      }
      pos = closeBracket + 1;
      continue;
    }

    let tok = readCSharpIdent(text, pos);
    if (tok === undefined || tok.escaped) {
      break;
    }

    if (tok.ident === "extern") {
      const afterExtern = skipCStyleTrivia(text, tok.end);
      const aliasKw = readCSharpIdent(text, afterExtern);
      if (aliasKw === undefined || aliasKw.escaped || aliasKw.ident !== "alias") {
        break;
      }
      const afterAlias = skipCStyleTrivia(text, aliasKw.end);
      const aliasName = readCSharpIdent(text, afterAlias);
      if (aliasName === undefined) {
        break;
      }
      const semiPos = skipCStyleTrivia(text, aliasName.end);
      if (text[semiPos] !== ";") {
        break;
      }
      if (blockDepth === 0) {
        lastEndPos = semiPos;
      }
      pos = semiPos + 1;
      continue;
    }

    if (tok.ident === "global") {
      const afterGlobal = skipCStyleTrivia(text, tok.end);
      const nextTok = readCSharpIdent(text, afterGlobal);
      if (nextTok === undefined || nextTok.escaped || nextTok.ident !== "using") {
        break;
      }
      tok = nextTok;
    }

    if (tok.ident === "using") {
      const semi = scanCSharpUsingEnd(text, tok.end);
      if (semi < 0) {
        break;
      }
      if (blockDepth === 0) {
        lastEndPos = semi;
      }
      pos = semi + 1;
      continue;
    }

    if (tok.ident === "namespace") {
      let cur = skipCStyleTrivia(text, tok.end);
      const firstSeg = readCSharpIdent(text, cur);
      if (firstSeg === undefined) {
        break;
      }
      cur = firstSeg.end;
      let semiPos = -1;
      while (cur < text.length) {
        cur = skipCStyleTrivia(text, cur);
        if (cur >= text.length) {
          break;
        }
        const ch = text[cur];
        if (ch === ";") {
          semiPos = cur;
          break;
        }
        if (ch === ".") {
          cur = skipCStyleTrivia(text, cur + 1);
          const seg = readCSharpIdent(text, cur);
          if (seg === undefined) {
            break;
          }
          cur = seg.end;
          continue;
        }
        break;
      }
      if (semiPos < 0) {
        break;
      }
      if (blockDepth === 0) {
        lastEndPos = semiPos;
      }
      pos = semiPos + 1;
      continue;
    }

    break;
  }

  if (lastEndPos >= 0) {
    return lineIndexAt(lineStarts, lastEndPos);
  }
  return scanLeadingCStyleBannerEnd(text, lineStarts, false, true);
}

/**
 * Extract the contiguous top-of-file header region (`1..preambleEnd1`) before
 * the first non-header top-level declaration, stopping strictly before any
 * outer doc comments or outer attributes belonging to that declaration.
 * Returns `undefined` when the file has no header, contains only whitespace, or
 * `targetLine1` falls outside `1..preambleEnd1`.
 */
export function extractFileHeaderSlice(
  rawText: string,
  languageId: string,
  targetLine1: number,
  opts?: ExtractFileHeaderOptions,
): FileHeaderSlice | undefined {
  if (!Number.isInteger(targetLine1) || targetLine1 < 1) {
    return undefined;
  }
  const lines = splitNormalizedLines(rawText);
  if (lines.length === 0) {
    return undefined;
  }

  let endIdx: number | undefined;
  switch (languageId) {
    case "rust": {
      const text = lines.join("\n");
      endIdx = scanRustHeaderEnd(text, buildLineStarts(lines));
      break;
    }
    case "typescript":
    case "javascript":
    case "typescriptreact":
    case "javascriptreact": {
      const text = lines.join("\n");
      endIdx = scanTsHeaderEnd(text, buildLineStarts(lines));
      break;
    }
    case "go": {
      const text = lines.join("\n");
      endIdx = scanGoHeaderEnd(text, buildLineStarts(lines));
      break;
    }
    case "python": {
      endIdx = scanPythonHeaderEnd(lines);
      break;
    }
    case "csharp": {
      const text = lines.join("\n");
      endIdx = scanCSharpHeaderEnd(text, buildLineStarts(lines));
      break;
    }
    default:
      return undefined;
  }

  if (endIdx === undefined || endIdx < 0) {
    return undefined;
  }
  let trimmedEndIdx = Math.min(endIdx, lines.length - 1);
  while (trimmedEndIdx >= 0 && lines[trimmedEndIdx].trim() === "") {
    trimmedEndIdx -= 1;
  }
  if (trimmedEndIdx < 0) {
    return undefined;
  }

  let firstNonBlankIdx = -1;
  for (let i = 0; i <= trimmedEndIdx; i++) {
    if (lines[i].trim() !== "") {
      firstNonBlankIdx = i;
      break;
    }
  }
  if (firstNonBlankIdx < 0) {
    return undefined;
  }

  const preambleEnd1 = trimmedEndIdx + 1;
  if (targetLine1 > preambleEnd1) {
    return undefined;
  }

  const maxLines =
    opts?.maxLines !== undefined && Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 0;
  const context =
    opts?.context !== undefined && Number.isInteger(opts.context) && opts.context > 0 ? opts.context : 0;

  let symStart1 = 1;
  let symEnd1 = preambleEnd1;
  let truncated = false;
  let anchoredLine: number | undefined;

  if (maxLines > 0 && preambleEnd1 > maxLines) {
    truncated = true;
    if (targetLine1 <= maxLines) {
      symStart1 = 1;
      symEnd1 = maxLines;
    } else {
      let winStart = targetLine1 - Math.floor(maxLines / 2);
      if (winStart < 1) {
        winStart = 1;
      }
      let winEnd = winStart + maxLines - 1;
      if (winEnd > preambleEnd1) {
        winEnd = preambleEnd1;
        winStart = Math.max(1, winEnd - maxLines + 1);
      }
      symStart1 = winStart;
      symEnd1 = winEnd;
      if (symStart1 > 1) {
        anchoredLine = targetLine1;
      }
    }
  }

  const outStart1 = Math.max(1, symStart1 - context);
  const outEnd1 = Math.min(lines.length, symEnd1 + context);

  return {
    startLine: outStart1,
    endLine: outEnd1,
    defLine: firstNonBlankIdx + 1,
    totalHeaderLines: preambleEnd1,
    ...(context > 0 ? { symbolStartLine: symStart1, symbolEndLine: symEnd1 } : {}),
    truncated,
    ...(anchoredLine !== undefined ? { anchoredLine } : {}),
    text: lines.slice(outStart1 - 1, outEnd1).join("\n"),
  };
}
