/**
 * Pure zero-LSP, zero-dependency lexical scanners for Rust macros:
 *   - Brace-delimited item-wrapper macros (`cfg_net! { ... }`,
 *     `cfg_io_util! { ... }`, `cfg_not_wasip1! { ... }`, `pin_project! { ... }`)
 *     at file top-level, inside `mod { ... }`, and inside `impl ... { ... }`,
 *     up to nesting depth 4.
 *   - Item-level declarative macro invocation lookup by 1-based line number
 *     (for `c80 body <file>:<line>`).
 *   - Same-file `macro_rules!` definition and generated `fn <method>` lookup
 *     (for `c80 body <file>::Type::method`).
 *
 * Strictly skips `macro_rules!` template bodies, function/method bodies,
 * comments (including nested block comments), strings, raw/byte/C strings,
 * char literals, and attributes so decoys and expression macros never leak.
 */

import type { OutlineSymbolKind } from "./addressing";

export const MAX_WRAPPER_MACRO_DEPTH = 4;

/** Enclosing non-macro (`macroDepth === 0`) container frame when a wrapper macro
 *  appears inside a plain `mod { ... }` or `impl ... { ... }` block. */
export interface RustMacroHostContainer {
  kind: "module" | "impl";
  /** Bare mod name or normalized `impl` header (e.g. `"impl TcpStream"`). */
  name: string;
  /** Trimmed header matching `rust-analyzer` conventions. */
  rawName: string;
  /** 0-based first attached outer attribute line or declaration line. */
  startLine0: number;
  /** 0-based inclusive closing line (`}`). */
  endLine0: number;
  /** 0-based line of `mod` or `impl` declaration keyword. */
  defLine0: number;
  /** 0-based line where declaration starts (`pub` / `unsafe` / keyword). */
  declLine0: number;
  /** 0-based character column where declaration starts on `declLine0`. */
  declChar0: number;
  /** 0-based character column of `startLine0` item start. */
  startChar0: number;
}

/** Synthesized Rust item or associated member extracted from a brace-delimited
 *  wrapper-macro invocation (`macroDepth >= 1`). */
export interface RustWrapperMacroItem {
  /** Bare identifier (`"TcpStream"`, `"connect"`, `"nested"`, `"four_deep"`),
   *  or normalized header for `impl` (`"impl TcpStream"`). */
  name: string;
  /** Raw name matching `rust-analyzer` `DocumentSymbol.name`. */
  rawName: string;
  kind: OutlineSymbolKind;
  /** 0-based first attached outer attribute line (or `declLine0` if none). */
  startLine0: number;
  /** 0-based inclusive closing line (`}` or `;`). */
  endLine0: number;
  /** 0-based line of the item identifier (or `impl` keyword for `impl` blocks). */
  defLine0: number;
  /** 0-based line of the item declaration head (`pub` / modifiers / keyword). */
  declLine0: number;
  /** 0-based character column of the declaration head on `declLine0`. */
  declChar0: number;
  /** 0-based exclusive end character column of the item on `endLine0`. */
  endChar0: number;
  /** 0-based character column of the identifier (or `impl` keyword) on `defLine0`. */
  defChar0: number;
  /** 0-based character column of `startLine0` item start. */
  startChar0: number;
  /** Wrapper-macro nesting depth (`1..MAX_WRAPPER_MACRO_DEPTH`). */
  macroDepth: number;
  /** Enclosing macroDepth-0 containers (outermost to innermost). */
  hostContainers: readonly RustMacroHostContainer[];
  /** Nested items inside this synthesized `mod` or `impl` container. */
  children: RustWrapperMacroItem[];
}

/** Item-level Rust macro invocation span located for `<file>:<line>`. */
export interface RustMacroInvocationSpan {
  macroName: string;
  /** 0-based line of the macro invocation head (`disk_start_pos!`). */
  startLine0: number;
  /** 0-based inclusive end line of the macro invocation (closing delimiter or `;`). */
  endLine0: number;
  /** Enclosing inline `mod` container names (outermost to innermost). */
  containers: string[];
  /** Raw text strictly inside the macro delimiters. */
  rawArgs: string;
  openCh: "(" | "[" | "{";
}

/** Same-file `macro_rules! <name>` definition span. */
export interface RustMacroRulesDef {
  macroName: string;
  /** 0-based line of `macro_rules!`. */
  startLine0: number;
  /** 0-based inclusive closing line of the definition. */
  endLine0: number;
  /** Exclusive character offsets of the inner macro body in `lines.join("\n")`. */
  bodyStart: number;
  bodyEnd: number;
  containers: string[];
}

// ---------------------------------------------------------------------------
// Lexical helpers (zero-dependency, string/raw-string/char/comment-aware)
// ---------------------------------------------------------------------------

const RUST_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\r\n])'/;
const RUST_BYTE_CHAR_LIT_RE = /^b'(?:\\(?:x[0-9a-fA-F]{2}|.)|[^'\\\r\n])'/;

const FILE_MOD_ITEM_KEYWORDS = new Set([
  "struct",
  "enum",
  "union",
  "trait",
  "type",
  "fn",
  "const",
  "static",
  "mod",
  "impl",
  "use",
  "extern",
]);

const IMPL_ITEM_KEYWORDS = new Set(["fn", "const", "type"]);

function buildLineStarts(lines: readonly string[]): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    starts.push(offset);
    offset += lines[i].length + 1;
  }
  return starts;
}

function lineIndexAt(lineStarts: readonly number[], pos: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= pos) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function isIdentStart(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z_]/.test(ch);
}

function isIdentContinue(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/** Skip a Rust raw/byte/C string literal starting at `start`, returning the
 *  index immediately after the closing delimiter, or `-1` if `start` does not
 *  begin such a literal. Raw identifiers (`r#ident`) return `-1`. */
function skipRustPrefixedString(text: string, start: number): number {
  const ch = text[start];
  if (ch !== "r" && ch !== "b" && ch !== "c") {
    return -1;
  }
  let p = start;
  let isRaw = false;
  if (ch === "b" || ch === "c") {
    if (text[p + 1] === '"') {
      return skipRustString(text, p + 1);
    }
    if (text[p + 1] === "r") {
      p += 2;
      isRaw = true;
    } else {
      return -1;
    }
  } else {
    p += 1;
    isRaw = true;
  }
  if (!isRaw) {
    return -1;
  }
  let hashes = 0;
  while (text[p] === "#") {
    hashes += 1;
    p += 1;
  }
  if (text[p] !== '"') {
    return -1;
  }
  p += 1;
  const closeMark = '"' + "#".repeat(hashes);
  const closeIdx = text.indexOf(closeMark, p);
  return closeIdx < 0 ? text.length : closeIdx + closeMark.length;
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

/** Skip a Rust char or byte-char literal (leaving lifetimes like `'a` untouched). */
function skipRustCharOrByteChar(text: string, start: number): number {
  const ch = text[start];
  if (ch === "'") {
    const m = RUST_CHAR_LIT_RE.exec(text.slice(start, start + 16));
    return m !== null ? start + m[0].length : -1;
  }
  if (ch === "b" && text[start + 1] === "'") {
    const m = RUST_BYTE_CHAR_LIT_RE.exec(text.slice(start, start + 16));
    return m !== null ? start + m[0].length : -1;
  }
  return -1;
}

/** Advance past whitespace and comments (both line and nested block comments). */
function skipRustTrivia(text: string, start: number, limit = text.length): number {
  let i = start;
  while (i < limit) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && i + 1 < limit && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (ch === "/" && i + 1 < limit && text[i + 1] === "*") {
      i = Math.min(limit, skipRustBlockComment(text, i));
      continue;
    }
    break;
  }
  return i;
}

/** Skip a balanced Rust delimited group `( )`, `[ ]`, or `{ }` starting at `openIdx`. */
function skipRustDelimited(
  text: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
  limit = text.length,
): number {
  let depth = 0;
  let i = openIdx;
  while (i < limit) {
    const ch = text[i];
    if (ch === "/" && i + 1 < limit && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (ch === "/" && i + 1 < limit && text[i + 1] === "*") {
      i = Math.min(limit, skipRustBlockComment(text, i));
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const strEnd = skipRustPrefixedString(text, i);
      if (strEnd >= 0) {
        i = Math.min(limit, strEnd);
        continue;
      }
      const bCharEnd = skipRustCharOrByteChar(text, i);
      if (bCharEnd >= 0) {
        i = Math.min(limit, bCharEnd);
        continue;
      }
    }
    if (ch === '"') {
      i = Math.min(limit, skipRustString(text, i));
      continue;
    }
    if (ch === "'") {
      const charEnd = skipRustCharOrByteChar(text, i);
      if (charEnd >= 0) {
        i = Math.min(limit, charEnd);
        continue;
      }
    }
    if (ch === openCh) {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === closeCh) {
      depth -= 1;
      i += 1;
      if (depth <= 0) {
        return i;
      }
      continue;
    }
    i += 1;
  }
  return limit;
}

/** Skip a Rust attribute (`#[...]` when `inner === false`, `#![...]` when `inner === true`).
 *  Returns the offset immediately after `]`, or `hashIdx` if not an attribute. */
function skipRustAttribute(text: string, hashIdx: number, inner: boolean, limit = text.length): number {
  if (text[hashIdx] !== "#") {
    return hashIdx;
  }
  let pos = hashIdx + 1;
  if (inner) {
    pos = skipRustTrivia(text, pos, limit);
    if (pos >= limit || text[pos] !== "!") {
      return hashIdx;
    }
    pos += 1;
  }
  pos = skipRustTrivia(text, pos, limit);
  if (pos >= limit || text[pos] !== "[") {
    return hashIdx;
  }
  return skipRustDelimited(text, pos, "[", "]", limit);
}

/** Skip balanced `<...>` generic/lifetime arguments (handling nested `(...)`,
 *  `[...]`, `{...}` const generics, strings, comments, and `->` / `=>`). */
function skipRustAngles(text: string, openIdx: number, limit = text.length): number {
  if (text[openIdx] !== "<") {
    return openIdx;
  }
  let depth = 0;
  let i = openIdx;
  while (i < limit) {
    const ch = text[i];
    if (ch === "/" && i + 1 < limit && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (ch === "/" && i + 1 < limit && text[i + 1] === "*") {
      i = Math.min(limit, skipRustBlockComment(text, i));
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const strEnd = skipRustPrefixedString(text, i);
      if (strEnd >= 0) {
        i = Math.min(limit, strEnd);
        continue;
      }
      const bCharEnd = skipRustCharOrByteChar(text, i);
      if (bCharEnd >= 0) {
        i = Math.min(limit, bCharEnd);
        continue;
      }
    }
    if (ch === '"') {
      i = Math.min(limit, skipRustString(text, i));
      continue;
    }
    if (ch === "'") {
      const charEnd = skipRustCharOrByteChar(text, i);
      if (charEnd >= 0) {
        i = Math.min(limit, charEnd);
        continue;
      }
    }
    if (ch === "(") {
      i = skipRustDelimited(text, i, "(", ")", limit);
      continue;
    }
    if (ch === "[") {
      i = skipRustDelimited(text, i, "[", "]", limit);
      continue;
    }
    if (ch === "{") {
      i = skipRustDelimited(text, i, "{", "}", limit);
      continue;
    }
    if (ch === "<") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ">" && text[i - 1] !== "-" && text[i - 1] !== "=") {
      depth -= 1;
      i += 1;
      if (depth <= 0) {
        return i;
      }
      continue;
    }
    i += 1;
  }
  return limit;
}

/** Read a Rust identifier (including raw identifiers like `r#type`). */
function readRustIdent(
  text: string,
  pos: number,
  limit = text.length,
): { ident: string; start: number; end: number; isRaw: boolean } | undefined {
  if (pos >= limit) {
    return undefined;
  }
  if (
    text[pos] === "r" &&
    pos + 2 < limit &&
    text[pos + 1] === "#" &&
    isIdentStart(text[pos + 2])
  ) {
    let end = pos + 3;
    while (end < limit && isIdentContinue(text[end])) {
      end += 1;
    }
    return { ident: text.slice(pos + 2, end), start: pos, end, isRaw: true };
  }
  if (!isIdentStart(text[pos])) {
    return undefined;
  }
  // Do not read string/char literal prefixes (`r"..."`, `r#"..."#`, `b"..."`, `br"..."`, `b'a'`, `c"..."`, `cr"..."`) as idents.
  if (text[pos] === "r" || text[pos] === "b" || text[pos] === "c") {
    if (skipRustPrefixedString(text, pos) >= 0 || skipRustCharOrByteChar(text, pos) >= 0) {
      return undefined;
    }
  }
  let end = pos + 1;
  while (end < limit && isIdentContinue(text[end])) {
    end += 1;
  }
  return { ident: text.slice(pos, end), start: pos, end, isRaw: false };
}

/** Skip consecutive whitespace, comments, and attributes (`#[...]` / `#![...]`),
 *  tracking the offset of the first outer attribute `#[...]` encountered. */
function skipTriviaAndAttributes(
  text: string,
  start: number,
  limit: number,
): { pos: number; firstOuterAttrPos?: number } {
  let pos = start;
  let firstOuterAttrPos: number | undefined;
  while (pos < limit) {
    pos = skipRustTrivia(text, pos, limit);
    if (pos >= limit) {
      break;
    }
    if (text[pos] === "#") {
      const innerEnd = skipRustAttribute(text, pos, true, limit);
      if (innerEnd > pos) {
        pos = innerEnd;
        continue;
      }
      const outerEnd = skipRustAttribute(text, pos, false, limit);
      if (outerEnd > pos) {
        if (firstOuterAttrPos === undefined) {
          firstOuterAttrPos = pos;
        }
        pos = outerEnd;
        continue;
      }
    }
    break;
  }
  return { pos, firstOuterAttrPos };
}

/** Parse optional visibility (`pub` / `pub(...)`) and item modifiers
 *  (`default`, `const` when followed by fn modifiers, `async`, `unsafe`,
 *  `extern ["ABI"]`, `auto` before `trait`). */
function consumeRustItemPrefix(
  text: string,
  start: number,
  limit: number,
): { pos: number; hasPrefix: boolean; keywordPos: number } {
  let pos = start;
  let hasPrefix = false;

  const first = readRustIdent(text, pos, limit);
  if (first !== undefined && !first.isRaw && first.ident === "pub") {
    hasPrefix = true;
    pos = skipRustTrivia(text, first.end, limit);
    if (pos < limit && text[pos] === "(") {
      pos = skipRustTrivia(text, skipRustDelimited(text, pos, "(", ")", limit), limit);
    }
  }

  while (pos < limit) {
    const tok = readRustIdent(text, pos, limit);
    if (tok === undefined || tok.isRaw) {
      break;
    }
    if (tok.ident === "default" || tok.ident === "async" || tok.ident === "unsafe") {
      const nextPos = skipRustTrivia(text, tok.end, limit);
      const nextTok = readRustIdent(text, nextPos, limit);
      if (
        nextTok !== undefined &&
        !nextTok.isRaw &&
        (nextTok.ident === "fn" ||
          nextTok.ident === "trait" ||
          nextTok.ident === "impl" ||
          nextTok.ident === "const" ||
          nextTok.ident === "type" ||
          nextTok.ident === "unsafe" ||
          nextTok.ident === "async" ||
          nextTok.ident === "extern" ||
          nextTok.ident === "auto")
      ) {
        hasPrefix = true;
        pos = nextPos;
        continue;
      }
      break;
    }
    if (tok.ident === "auto") {
      const nextPos = skipRustTrivia(text, tok.end, limit);
      const nextTok = readRustIdent(text, nextPos, limit);
      if (nextTok !== undefined && !nextTok.isRaw && nextTok.ident === "trait") {
        hasPrefix = true;
        pos = nextPos;
        continue;
      }
      break;
    }
    if (tok.ident === "const") {
      const nextPos = skipRustTrivia(text, tok.end, limit);
      const nextTok = readRustIdent(text, nextPos, limit);
      if (
        nextTok !== undefined &&
        !nextTok.isRaw &&
        (nextTok.ident === "fn" || nextTok.ident === "unsafe" || nextTok.ident === "async" || nextTok.ident === "extern")
      ) {
        hasPrefix = true;
        pos = nextPos;
        continue;
      }
      break;
    }
    if (tok.ident === "extern") {
      let nextPos = skipRustTrivia(text, tok.end, limit);
      if (nextPos < limit && text[nextPos] === '"') {
        nextPos = skipRustTrivia(text, skipRustString(text, nextPos), limit);
      } else if (nextPos < limit && (text[nextPos] === "r" || text[nextPos] === "c" || text[nextPos] === "b")) {
        const strEnd = skipRustPrefixedString(text, nextPos);
        if (strEnd >= 0) {
          nextPos = skipRustTrivia(text, strEnd, limit);
        }
      }
      const nextTok = readRustIdent(text, nextPos, limit);
      if (nextTok !== undefined && !nextTok.isRaw && nextTok.ident === "fn") {
        hasPrefix = true;
        pos = nextPos;
        continue;
      }
      break;
    }
    break;
  }

  return { pos, hasPrefix, keywordPos: pos };
}

/** Try to parse a Rust macro invocation head `[::]<path> ! <delim>` at `start`. */
function matchMacroInvocation(
  text: string,
  start: number,
  limit: number,
):
  | {
      macroName: string;
      isMacroRules: boolean;
      ruleDefName?: string;
      openCh: "(" | "[" | "{";
      openPos: number;
      closeEnd: number;
      stmtEndPos: number;
      nextPos: number;
    }
  | undefined {
  let pos = start;
  let leadingColonColon = false;
  if (text[pos] === ":" && pos + 1 < limit && text[pos + 1] === ":") {
    leadingColonColon = true;
    pos = skipRustTrivia(text, pos + 2, limit);
  }
  const first = readRustIdent(text, pos, limit);
  if (first === undefined) {
    return undefined;
  }
  let lastIdent = first.ident;
  let isMacroRules = !leadingColonColon && !first.isRaw && first.ident === "macro_rules";
  let cur = first.end;
  while (cur < limit) {
    const next = skipRustTrivia(text, cur, limit);
    if (text[next] === ":" && next + 1 < limit && text[next + 1] === ":") {
      const segPos = skipRustTrivia(text, next + 2, limit);
      const seg = readRustIdent(text, segPos, limit);
      if (seg === undefined) {
        return undefined;
      }
      lastIdent = seg.ident;
      isMacroRules = false;
      cur = seg.end;
      continue;
    }
    cur = next;
    break;
  }
  if (cur >= limit || text[cur] !== "!") {
    return undefined;
  }
  let afterBang = skipRustTrivia(text, cur + 1, limit);
  let ruleDefName: string | undefined;
  if (isMacroRules) {
    const defTok = readRustIdent(text, afterBang, limit);
    if (defTok !== undefined) {
      ruleDefName = defTok.ident;
      afterBang = skipRustTrivia(text, defTok.end, limit);
    }
  }
  const openCh = text[afterBang];
  if (openCh !== "(" && openCh !== "[" && openCh !== "{") {
    return undefined;
  }
  const closeCh = openCh === "(" ? ")" : openCh === "[" ? "]" : "}";
  const closeEnd = skipRustDelimited(text, afterBang, openCh, closeCh, limit);
  let stmtEndPos = Math.max(afterBang, closeEnd - 1);
  let nextPos = closeEnd;
  const maybeSemi = skipRustTrivia(text, closeEnd, limit);
  if (maybeSemi < limit && text[maybeSemi] === ";") {
    stmtEndPos = maybeSemi;
    nextPos = maybeSemi + 1;
  }
  return {
    macroName: lastIdent,
    isMacroRules,
    ...(ruleDefName !== undefined ? { ruleDefName } : {}),
    openCh,
    openPos: afterBang,
    closeEnd,
    stmtEndPos,
    nextPos,
  };
}

/** Strip Rust comments and trailing `where ...` clause from a raw `impl` header
 *  slice (everything from `impl` up to the opening `{`), producing a compact
 *  normalized header consistent with `addressing.ts`. */
function normalizeSynthImplHeader(rawHeader: string): string {
  // Remove comments while preserving strings/chars.
  let out = "";
  let i = 0;
  while (i < rawHeader.length) {
    const ch = rawHeader[i];
    if (ch === "/" && rawHeader[i + 1] === "/") {
      const nl = rawHeader.indexOf("\n", i + 2);
      out += " ";
      i = nl < 0 ? rawHeader.length : nl + 1;
      continue;
    }
    if (ch === "/" && rawHeader[i + 1] === "*") {
      out += " ";
      i = skipRustBlockComment(rawHeader, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustPrefixedString(rawHeader, i);
      if (end >= 0) {
        out += rawHeader.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(rawHeader, i);
      out += rawHeader.slice(i, end);
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }

  // Strip trailing `where ...` at delimiter depth 0.
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let cutAt = out.length;
  for (let p = 0; p < out.length; p++) {
    const ch = out[p];
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "<") angle += 1;
    else if (ch === ">" && out[p - 1] !== "-" && out[p - 1] !== "=" && angle > 0) angle -= 1;
    else if (paren === 0 && bracket === 0 && angle === 0 && out.startsWith("where", p)) {
      const prev = p > 0 ? out[p - 1] : " ";
      const next = out[p + 5] ?? " ";
      if (!isIdentContinue(prev) && !isIdentContinue(next)) {
        cutAt = p;
        break;
      }
    }
  }

  return out
    .slice(0, cutAt)
    .replace(/\s*::\s*/g, "::")
    .replace(/<\s+/g, "<")
    .replace(/\s+>/g, ">")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\[\s+/g, "[")
    .replace(/\s+\]/g, "]")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\s*\+\s*/g, " + ")
    .replace(/\s+/g, " ")
    .replace(/&\s+('[A-Za-z_][A-Za-z0-9_]*)(?!')/g, "&$1")
    .replace(/(^|::|\s)impl\s+</g, "$1impl<")
    .trim();
}

/** Scan forward from `start` until a top-level `{` or `;` (respecting balanced
 *  `<...>`, `(...)`, `[...]`, strings, comments, and char literals). */
function scanUntilBraceOrSemi(
  text: string,
  start: number,
  limit: number,
  stopOnBrace: boolean,
): { kind: "brace" | "semi" | "eof"; pos: number } {
  let i = start;
  while (i < limit) {
    const ch = text[i];
    if (ch === "/" && i + 1 < limit && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (ch === "/" && i + 1 < limit && text[i + 1] === "*") {
      i = Math.min(limit, skipRustBlockComment(text, i));
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const strEnd = skipRustPrefixedString(text, i);
      if (strEnd >= 0) {
        i = Math.min(limit, strEnd);
        continue;
      }
      const bCharEnd = skipRustCharOrByteChar(text, i);
      if (bCharEnd >= 0) {
        i = Math.min(limit, bCharEnd);
        continue;
      }
    }
    if (ch === '"') {
      i = Math.min(limit, skipRustString(text, i));
      continue;
    }
    if (ch === "'") {
      const charEnd = skipRustCharOrByteChar(text, i);
      if (charEnd >= 0) {
        i = Math.min(limit, charEnd);
        continue;
      }
    }
    if (ch === "(") {
      i = skipRustDelimited(text, i, "(", ")", limit);
      continue;
    }
    if (ch === "[") {
      i = skipRustDelimited(text, i, "[", "]", limit);
      continue;
    }
    if (ch === "<") {
      i = skipRustAngles(text, i, limit);
      continue;
    }
    if (ch === "{") {
      if (stopOnBrace) {
        return { kind: "brace", pos: i };
      }
      i = skipRustDelimited(text, i, "{", "}", limit);
      continue;
    }
    if (ch === ";") {
      return { kind: "semi", pos: i };
    }
    i += 1;
  }
  return { kind: "eof", pos: limit };
}

/** True when a brace-delimited macro body begins (after trivia and attributes)
 *  with a Rust item/method declaration or another wrapper-macro invocation. */
function bodyLooksLikeWrapperMacro(
  text: string,
  bodyStart: number,
  bodyEnd: number,
  scopeKind: "file" | "mod" | "impl",
  remainingDepth: number,
): boolean {
  const { pos } = skipTriviaAndAttributes(text, bodyStart, bodyEnd);
  if (pos >= bodyEnd) {
    return false;
  }

  // Check for a concrete Rust item/method declaration.
  const prefix = consumeRustItemPrefix(text, pos, bodyEnd);
  const kwTok = readRustIdent(text, prefix.pos, bodyEnd);
  if (kwTok !== undefined && !kwTok.isRaw) {
    const allowed = scopeKind === "impl" ? IMPL_ITEM_KEYWORDS : FILE_MOD_ITEM_KEYWORDS;
    if (allowed.has(kwTok.ident)) {
      if (kwTok.ident === "impl" || kwTok.ident === "use") {
        // Reject macro metavariables like `impl $name` or `use $p`.
        const afterKw = skipRustTrivia(text, kwTok.end, bodyEnd);
        return afterKw < bodyEnd && text[afterKw] !== "$";
      }
      if (kwTok.ident === "extern") {
        let afterKw = skipRustTrivia(text, kwTok.end, bodyEnd);
        if (afterKw >= bodyEnd || text[afterKw] === "$") {
          return false;
        }
        if (text[afterKw] === '"') {
          afterKw = skipRustTrivia(text, skipRustString(text, afterKw), bodyEnd);
        } else if (text[afterKw] === "r" || text[afterKw] === "c" || text[afterKw] === "b") {
          const strEnd = skipRustPrefixedString(text, afterKw);
          if (strEnd >= 0) {
            afterKw = skipRustTrivia(text, strEnd, bodyEnd);
          }
        }
        if (afterKw >= bodyEnd || text[afterKw] === "$") {
          return false;
        }
        if (text[afterKw] === "{") {
          return true;
        }
        const nextTok = readRustIdent(text, afterKw, bodyEnd);
        if (nextTok !== undefined && !nextTok.isRaw && (nextTok.ident === "crate" || nextTok.ident === "fn")) {
          const afterNext = skipRustTrivia(text, nextTok.end, bodyEnd);
          return afterNext < bodyEnd && text[afterNext] !== "$";
        }
        return false;
      }
      let afterKw = skipRustTrivia(text, kwTok.end, bodyEnd);
      if (kwTok.ident === "static") {
        for (;;) {
          const maybeMod = readRustIdent(text, afterKw, bodyEnd);
          if (maybeMod !== undefined && !maybeMod.isRaw && (maybeMod.ident === "mut" || maybeMod.ident === "ref")) {
            afterKw = skipRustTrivia(text, maybeMod.end, bodyEnd);
            continue;
          }
          break;
        }
      }
      // Must be followed by a real identifier (not `$name` metavariable or punctuation).
      const nameTok = readRustIdent(text, afterKw, bodyEnd);
      if (nameTok !== undefined) {
        return true;
      }
    }
  }

  // Check for a nested brace-delimited wrapper macro invocation (`cfg_b! { ... }`).
  if (!prefix.hasPrefix && remainingDepth > 0) {
    const nested = matchMacroInvocation(text, pos, bodyEnd);
    if (nested !== undefined && !nested.isMacroRules && nested.openCh === "{") {
      return bodyLooksLikeWrapperMacro(
        text,
        nested.openPos + 1,
        Math.max(nested.openPos + 1, nested.closeEnd - 1),
        scopeKind,
        remainingDepth - 1,
      );
    }
  }

  return false;
}

function scanItemScope(
  text: string,
  startPos: number,
  endPos: number,
  lineStarts: readonly number[],
  scopeKind: "file" | "mod" | "impl",
  macroDepth: number,
  hostContainers: readonly RustMacroHostContainer[],
  out: RustWrapperMacroItem[],
): void {
  let pos = startPos;
  while (pos < endPos) {
    const { pos: itemStart, firstOuterAttrPos } = skipTriviaAndAttributes(text, pos, endPos);
    if (itemStart >= endPos) {
      break;
    }

    const prefix = consumeRustItemPrefix(text, itemStart, endPos);
    const kwTok = readRustIdent(text, prefix.pos, endPos);

    // 1. Skip `macro_rules! <name> { ... }` definitions completely.
    if (!prefix.hasPrefix && kwTok !== undefined && !kwTok.isRaw && kwTok.ident === "macro_rules") {
      const mac = matchMacroInvocation(text, itemStart, endPos);
      if (mac !== undefined && mac.isMacroRules) {
        pos = mac.nextPos;
        continue;
      }
    }

    // 2. Skip `extern crate ...;` and `extern ["ABI"] { ... }` blocks cleanly.
    if (kwTok !== undefined && !kwTok.isRaw && kwTok.ident === "extern") {
      const stop = scanUntilBraceOrSemi(text, kwTok.end, endPos, true);
      pos =
        stop.kind === "brace"
          ? skipRustDelimited(text, stop.pos, "{", "}", endPos)
          : stop.kind === "semi"
            ? stop.pos + 1
            : endPos;
      continue;
    }

    // 3. Skip `use ...;` statements cleanly.
    if (kwTok !== undefined && !kwTok.isRaw && kwTok.ident === "use") {
      const stop = scanUntilBraceOrSemi(text, kwTok.end, endPos, false);
      pos = stop.kind === "semi" ? stop.pos + 1 : endPos;
      continue;
    }

    const effectiveStartPos = firstOuterAttrPos ?? itemStart;
    const startLine0 = lineIndexAt(lineStarts, effectiveStartPos);
    const declLine0 = lineIndexAt(lineStarts, itemStart);
    const startChar0 = effectiveStartPos - lineStarts[startLine0];
    const declChar0 = itemStart - lineStarts[declLine0];

    // 4. Concrete Rust items & associated members.
    if (kwTok !== undefined && !kwTok.isRaw) {
      // 4a. `fn` (function at file/mod scope, method inside impl scope).
      if (kwTok.ident === "fn") {
        const namePos = skipRustTrivia(text, kwTok.end, endPos);
        const nameTok = readRustIdent(text, namePos, endPos);
        if (nameTok !== undefined) {
          const stop = scanUntilBraceOrSemi(text, nameTok.end, endPos, true);
          const itemEndPos =
            stop.kind === "brace"
              ? skipRustDelimited(text, stop.pos, "{", "}", endPos)
              : stop.kind === "semi"
                ? stop.pos + 1
                : endPos;
          const endPosInclusive = Math.max(itemStart, itemEndPos - 1);
          const endLine0 = lineIndexAt(lineStarts, endPosInclusive);
          const endChar0 = endPosInclusive - lineStarts[endLine0] + 1;
          const defLine0 = lineIndexAt(lineStarts, nameTok.start);
          const defChar0 = nameTok.start - lineStarts[defLine0];
          if (macroDepth >= 1) {
            out.push({
              name: nameTok.ident,
              rawName: nameTok.ident,
              kind: scopeKind === "impl" ? "method" : "function",
              startLine0,
              endLine0,
              defLine0,
              declLine0,
              declChar0,
              endChar0,
              defChar0,
              startChar0,
              macroDepth,
              hostContainers,
              children: [],
            });
          }
          pos = Math.max(itemStart + 1, itemEndPos);
          continue;
        }
      }

      // 4b. `struct`, `enum`, `union`, `trait` (file/mod scope only).
      if (
        scopeKind !== "impl" &&
        (kwTok.ident === "struct" || kwTok.ident === "enum" || kwTok.ident === "union" || kwTok.ident === "trait")
      ) {
        const namePos = skipRustTrivia(text, kwTok.end, endPos);
        const nameTok = readRustIdent(text, namePos, endPos);
        if (nameTok !== undefined) {
          const stop = scanUntilBraceOrSemi(text, nameTok.end, endPos, true);
          const itemEndPos =
            stop.kind === "brace"
              ? skipRustDelimited(text, stop.pos, "{", "}", endPos)
              : stop.kind === "semi"
                ? stop.pos + 1
                : endPos;
          const endPosInclusive = Math.max(itemStart, itemEndPos - 1);
          const endLine0 = lineIndexAt(lineStarts, endPosInclusive);
          const endChar0 = endPosInclusive - lineStarts[endLine0] + 1;
          const defLine0 = lineIndexAt(lineStarts, nameTok.start);
          const defChar0 = nameTok.start - lineStarts[defLine0];
          if (macroDepth >= 1) {
            const kind: OutlineSymbolKind =
              kwTok.ident === "enum" ? "enum" : kwTok.ident === "trait" ? "trait" : "struct";
            out.push({
              name: nameTok.ident,
              rawName: nameTok.ident,
              kind,
              startLine0,
              endLine0,
              defLine0,
              declLine0,
              declChar0,
              endChar0,
              defChar0,
              startChar0,
              macroDepth,
              hostContainers,
              children: [],
            });
          }
          pos = Math.max(itemStart + 1, itemEndPos);
          continue;
        }
      }

      // 4c. `type`, `const`, `static`.
      if (kwTok.ident === "type" || kwTok.ident === "const" || (scopeKind !== "impl" && kwTok.ident === "static")) {
        let namePos = skipRustTrivia(text, kwTok.end, endPos);
        if (kwTok.ident === "static") {
          for (;;) {
            const maybeMod = readRustIdent(text, namePos, endPos);
            if (maybeMod !== undefined && !maybeMod.isRaw && (maybeMod.ident === "mut" || maybeMod.ident === "ref")) {
              namePos = skipRustTrivia(text, maybeMod.end, endPos);
              continue;
            }
            break;
          }
        }
        const nameTok = readRustIdent(text, namePos, endPos);
        if (nameTok !== undefined) {
          const stop = scanUntilBraceOrSemi(text, nameTok.end, endPos, false);
          const itemEndPos = stop.kind === "semi" ? stop.pos + 1 : endPos;
          const endPosInclusive = Math.max(itemStart, itemEndPos - 1);
          const endLine0 = lineIndexAt(lineStarts, endPosInclusive);
          const endChar0 = endPosInclusive - lineStarts[endLine0] + 1;
          const defLine0 = lineIndexAt(lineStarts, nameTok.start);
          const defChar0 = nameTok.start - lineStarts[defLine0];
          if (macroDepth >= 1 && nameTok.ident !== "_") {
            out.push({
              name: nameTok.ident,
              rawName: nameTok.ident,
              kind: kwTok.ident === "type" ? "type" : "constant",
              startLine0,
              endLine0,
              defLine0,
              declLine0,
              declChar0,
              endChar0,
              defChar0,
              startChar0,
              macroDepth,
              hostContainers,
              children: [],
            });
          }
          pos = Math.max(itemStart + 1, itemEndPos);
          continue;
        }
      }

      // 4d. `mod` (external `mod foo;` or inline `mod foo { ... }`).
      if (scopeKind !== "impl" && kwTok.ident === "mod") {
        const namePos = skipRustTrivia(text, kwTok.end, endPos);
        const nameTok = readRustIdent(text, namePos, endPos);
        if (nameTok !== undefined) {
          const afterName = skipRustTrivia(text, nameTok.end, endPos);
          const defLine0 = lineIndexAt(lineStarts, nameTok.start);
          const defChar0 = nameTok.start - lineStarts[defLine0];
          if (text[afterName] === ";") {
            const endLine0 = lineIndexAt(lineStarts, afterName);
            const endChar0 = afterName - lineStarts[endLine0] + 1;
            if (macroDepth >= 1) {
              out.push({
                name: nameTok.ident,
                rawName: nameTok.ident,
                kind: "module",
                startLine0,
                endLine0,
                defLine0,
                declLine0,
                declChar0,
                endChar0,
                defChar0,
                startChar0,
                macroDepth,
                hostContainers,
                children: [],
              });
            }
            pos = afterName + 1;
            continue;
          }
          if (text[afterName] === "{") {
            const closeEnd = skipRustDelimited(text, afterName, "{", "}", endPos);
            const endPosInclusive = Math.max(afterName, closeEnd - 1);
            const endLine0 = lineIndexAt(lineStarts, endPosInclusive);
            const endChar0 = endPosInclusive - lineStarts[endLine0] + 1;
            const innerEnd = Math.max(afterName + 1, closeEnd - 1);
            if (macroDepth >= 1) {
              const modChildren: RustWrapperMacroItem[] = [];
              scanItemScope(text, afterName + 1, innerEnd, lineStarts, "mod", macroDepth, [], modChildren);
              out.push({
                name: nameTok.ident,
                rawName: nameTok.ident,
                kind: "module",
                startLine0,
                endLine0,
                defLine0,
                declLine0,
                declChar0,
                endChar0,
                defChar0,
                startChar0,
                macroDepth,
                hostContainers,
                children: modChildren,
              });
            } else {
              const nextHosts: RustMacroHostContainer[] = [
                ...hostContainers,
                {
                  kind: "module",
                  name: nameTok.ident,
                  rawName: nameTok.ident,
                  startLine0,
                  endLine0,
                  defLine0,
                  declLine0,
                  declChar0,
                  startChar0,
                },
              ];
              scanItemScope(text, afterName + 1, innerEnd, lineStarts, "mod", 0, nextHosts, out);
            }
            pos = Math.max(itemStart + 1, closeEnd);
            continue;
          }
        }
      }

      // 4e. `impl` block.
      if (scopeKind !== "impl" && kwTok.ident === "impl") {
        const stop = scanUntilBraceOrSemi(text, kwTok.end, endPos, true);
        if (stop.kind === "brace") {
          const closeEnd = skipRustDelimited(text, stop.pos, "{", "}", endPos);
          const endPosInclusive = Math.max(stop.pos, closeEnd - 1);
          const endLine0 = lineIndexAt(lineStarts, endPosInclusive);
          const endChar0 = endPosInclusive - lineStarts[endLine0] + 1;
          const defLine0 = lineIndexAt(lineStarts, kwTok.start);
          const defChar0 = kwTok.start - lineStarts[defLine0];
          const header = normalizeSynthImplHeader(text.slice(itemStart, stop.pos));
          const innerEnd = Math.max(stop.pos + 1, closeEnd - 1);
          if (header.length > 0 && !header.includes("$")) {
            if (macroDepth >= 1) {
              const implChildren: RustWrapperMacroItem[] = [];
              scanItemScope(text, stop.pos + 1, innerEnd, lineStarts, "impl", macroDepth, [], implChildren);
              out.push({
                name: header,
                rawName: header,
                kind: "impl",
                startLine0,
                endLine0,
                defLine0,
                declLine0,
                declChar0,
                endChar0,
                defChar0,
                startChar0,
                macroDepth,
                hostContainers,
                children: implChildren,
              });
            } else {
              const nextHosts: RustMacroHostContainer[] = [
                ...hostContainers,
                {
                  kind: "impl",
                  name: header,
                  rawName: header,
                  startLine0,
                  endLine0,
                  defLine0,
                  declLine0,
                  declChar0,
                  startChar0,
                },
              ];
              scanItemScope(text, stop.pos + 1, innerEnd, lineStarts, "impl", 0, nextHosts, out);
            }
          }
          pos = Math.max(itemStart + 1, closeEnd);
          continue;
        }
      }
    }

    // 5. Macro invocation in item position (`[::]<path>! { ... }` / `(...)` / `[...]`).
    if (!prefix.hasPrefix) {
      const mac = matchMacroInvocation(text, itemStart, endPos);
      if (mac !== undefined) {
        if (
          !mac.isMacroRules &&
          mac.openCh === "{" &&
          macroDepth < MAX_WRAPPER_MACRO_DEPTH &&
          bodyLooksLikeWrapperMacro(
            text,
            mac.openPos + 1,
            Math.max(mac.openPos + 1, mac.closeEnd - 1),
            scopeKind,
            MAX_WRAPPER_MACRO_DEPTH - (macroDepth + 1),
          )
        ) {
          scanItemScope(
            text,
            mac.openPos + 1,
            Math.max(mac.openPos + 1, mac.closeEnd - 1),
            lineStarts,
            scopeKind,
            macroDepth + 1,
            hostContainers,
            out,
          );
        }
        pos = Math.max(itemStart + 1, mac.nextPos);
        continue;
      }
    }

    // 6. Unrecognized token at item start: advance safely without stalling.
    const ch = text[itemStart];
    if (ch === "{") {
      pos = skipRustDelimited(text, itemStart, "{", "}", endPos);
    } else if (ch === "(") {
      pos = skipRustDelimited(text, itemStart, "(", ")", endPos);
    } else if (ch === "[") {
      pos = skipRustDelimited(text, itemStart, "[", "]", endPos);
    } else if (ch === ";") {
      pos = itemStart + 1;
    } else if (kwTok !== undefined && kwTok.end > itemStart) {
      pos = kwTok.end;
    } else {
      pos = itemStart + 1;
    }
  }
}

/** Scan a Rust source file for concrete items and `impl` methods wrapped inside
 *  brace-delimited item-wrapper macros (`cfg_net! { ... }`, `cfg_not_wasip1! { ... }`,
 *  etc.) up to nesting depth `MAX_WRAPPER_MACRO_DEPTH` (4). */
export function scanRustWrapperMacros(lines: readonly string[]): RustWrapperMacroItem[] {
  if (lines.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  // Fast exit when the file contains no `!` token at all.
  if (!text.includes("!")) {
    return [];
  }
  const lineStarts = buildLineStarts(lines);
  const out: RustWrapperMacroItem[] = [];
  scanItemScope(text, 0, text.length, lineStarts, "file", 0, [], out);
  return out;
}

/** True when a Rust macro invocation starting on `macroStartLine0` is a
 *  brace-delimited wrapper macro whose body begins with concrete Rust items or
 *  nested wrapper macros (distinguishing `cfg_net! { pub struct TcpStream }`
 *  from paren-delimited `define_id!(pub struct CustomId)` and token-list
 *  declarative macros `disk_start_pos! { MetablockDiskStartPos, ... }`). */
export function isRustBraceWrapperMacroAtLine(lines: readonly string[], macroStartLine0: number): boolean {
  if (macroStartLine0 < 0 || macroStartLine0 >= lines.length) {
    return false;
  }
  const text = lines.join("\n");
  const lineStarts = buildLineStarts(lines);
  const { pos: start } = skipTriviaAndAttributes(text, lineStarts[macroStartLine0], text.length);
  const mac = matchMacroInvocation(text, start, text.length);
  if (mac === undefined || mac.isMacroRules || mac.openCh !== "{") {
    return false;
  }
  return bodyLooksLikeWrapperMacro(
    text,
    mac.openPos + 1,
    Math.max(mac.openPos + 1, mac.closeEnd - 1),
    "file",
    MAX_WRAPPER_MACRO_DEPTH - 1,
  );
}

// ---------------------------------------------------------------------------
// Item-level declarative-macro `:line` lookup & same-file `macro_rules!`
// generated-method lookup
// ---------------------------------------------------------------------------

// Walk upward from `startLine0` across contiguous attached Rust outer
// attributes (`#[...]`) and doc comments (`///` or block doc comments),
// stopping at blank lines or code.
function findAttachedMacroStartLine0(lines: readonly string[], startLine0: number): number {
  let cur = startLine0;
  let inBlockComment = false;
  for (let i = startLine0 - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed.length === 0) {
      if (inBlockComment) {
        continue;
      }
      break;
    }
    if (inBlockComment) {
      cur = i;
      if (trimmed.includes("/*")) {
        inBlockComment = false;
      }
      continue;
    }
    if (trimmed.startsWith("///") || trimmed.startsWith("#[")) {
      cur = i;
      continue;
    }
    if (trimmed.endsWith("*/")) {
      cur = i;
      if (!trimmed.includes("/*")) {
        inBlockComment = true;
      }
      continue;
    }
    // Continuation of multi-line outer attribute ending in `]`.
    if (trimmed.endsWith("]")) {
      let j = i;
      let foundAttr = false;
      while (j >= 0) {
        const t = lines[j].trim();
        if (t.length === 0) {
          break;
        }
        if (t.startsWith("#[")) {
          foundAttr = true;
          cur = j;
          i = j;
          break;
        }
        j -= 1;
      }
      if (foundAttr) {
        continue;
      }
    }
    break;
  }
  return cur;
}

function collectItemMacroInvocations(
  text: string,
  startPos: number,
  endPos: number,
  lineStarts: readonly number[],
  containers: readonly string[],
  out: RustMacroInvocationSpan[],
): void {
  let pos = startPos;
  while (pos < endPos) {
    const { pos: itemStart } = skipTriviaAndAttributes(text, pos, endPos);
    if (itemStart >= endPos) {
      break;
    }
    const prefix = consumeRustItemPrefix(text, itemStart, endPos);
    const kwTok = readRustIdent(text, prefix.pos, endPos);

    if (!prefix.hasPrefix && kwTok !== undefined && !kwTok.isRaw && kwTok.ident === "macro_rules") {
      const mac = matchMacroInvocation(text, itemStart, endPos);
      if (mac !== undefined && mac.isMacroRules) {
        pos = mac.nextPos;
        continue;
      }
    }

    if (kwTok !== undefined && !kwTok.isRaw) {
      if (kwTok.ident === "mod") {
        const namePos = skipRustTrivia(text, kwTok.end, endPos);
        const nameTok = readRustIdent(text, namePos, endPos);
        if (nameTok !== undefined) {
          const afterName = skipRustTrivia(text, nameTok.end, endPos);
          if (text[afterName] === ";") {
            pos = afterName + 1;
            continue;
          }
          if (text[afterName] === "{") {
            const closeEnd = skipRustDelimited(text, afterName, "{", "}", endPos);
            collectItemMacroInvocations(
              text,
              afterName + 1,
              Math.max(afterName + 1, closeEnd - 1),
              lineStarts,
              [...containers, nameTok.ident],
              out,
            );
            pos = Math.max(itemStart + 1, closeEnd);
            continue;
          }
        }
      }
      if (
        kwTok.ident === "fn" ||
        kwTok.ident === "struct" ||
        kwTok.ident === "enum" ||
        kwTok.ident === "union" ||
        kwTok.ident === "trait" ||
        kwTok.ident === "impl" ||
        kwTok.ident === "extern"
      ) {
        const stop = scanUntilBraceOrSemi(text, kwTok.end, endPos, true);
        pos =
          stop.kind === "brace"
            ? skipRustDelimited(text, stop.pos, "{", "}", endPos)
            : stop.kind === "semi"
              ? stop.pos + 1
              : endPos;
        continue;
      }
      if (kwTok.ident === "use" || kwTok.ident === "type" || kwTok.ident === "const" || kwTok.ident === "static") {
        const stop = scanUntilBraceOrSemi(text, kwTok.end, endPos, false);
        pos = stop.kind === "semi" ? stop.pos + 1 : endPos;
        continue;
      }
    }

    if (!prefix.hasPrefix) {
      const mac = matchMacroInvocation(text, itemStart, endPos);
      if (mac !== undefined && !mac.isMacroRules) {
        out.push({
          macroName: mac.macroName,
          startLine0: lineIndexAt(lineStarts, itemStart),
          endLine0: lineIndexAt(lineStarts, mac.stmtEndPos),
          containers: [...containers],
          rawArgs: text.slice(mac.openPos + 1, Math.max(mac.openPos + 1, mac.closeEnd - 1)),
          openCh: mac.openCh,
        });
        pos = Math.max(itemStart + 1, mac.nextPos);
        continue;
      }
    }

    const ch = text[itemStart];
    if (ch === "{") {
      pos = skipRustDelimited(text, itemStart, "{", "}", endPos);
    } else if (ch === "(") {
      pos = skipRustDelimited(text, itemStart, "(", ")", endPos);
    } else if (ch === "[") {
      pos = skipRustDelimited(text, itemStart, "[", "]", endPos);
    } else if (ch === ";") {
      pos = itemStart + 1;
    } else if (kwTok !== undefined && kwTok.end > itemStart) {
      pos = kwTok.end;
    } else {
      pos = itemStart + 1;
    }
  }
}

/** Find the item-level Rust macro invocation covering 1-based `targetLine1`
 *  (including its attached doc comments / outer attributes). Excludes
 *  `macro_rules!` definitions and expression macros inside function bodies. */
export function findRustMacroInvocationAtLine(
  lines: readonly string[],
  targetLine1: number,
): RustMacroInvocationSpan | undefined {
  if (lines.length === 0 || targetLine1 < 1 || targetLine1 > lines.length) {
    return undefined;
  }
  const text = lines.join("\n");
  if (!text.includes("!")) {
    return undefined;
  }
  const lineStarts = buildLineStarts(lines);
  const targetLine0 = targetLine1 - 1;
  const invocations: RustMacroInvocationSpan[] = [];
  collectItemMacroInvocations(text, 0, text.length, lineStarts, [], invocations);
  for (const inv of invocations) {
    const attachedStart0 = findAttachedMacroStartLine0(lines, inv.startLine0);
    if (targetLine0 >= attachedStart0 && targetLine0 <= inv.endLine0) {
      return inv;
    }
  }
  return undefined;
}

/** Extract the primary declared type/item name from declarative-macro argument
 *  text (e.g. `MetablockDiskStartPos` from `disk_start_pos! { MetablockDiskStartPos, ... }`
 *  or `ExternalId` from `define_id!(ExternalId)`), or `undefined` when none is
 *  unambiguously declared. */
export function extractRustMacroDeclaredPrimaryName(rawArgs: string): string | undefined {
  const { pos } = skipTriviaAndAttributes(rawArgs, 0, rawArgs.length);
  if (pos >= rawArgs.length) {
    return undefined;
  }
  const prefix = consumeRustItemPrefix(rawArgs, pos, rawArgs.length);
  const tok = readRustIdent(rawArgs, prefix.pos, rawArgs.length);
  if (tok === undefined) {
    return undefined;
  }
  // Explicit item keyword form: `pub struct CustomId(...)`
  if (
    !tok.isRaw &&
    (tok.ident === "struct" ||
      tok.ident === "enum" ||
      tok.ident === "union" ||
      tok.ident === "trait" ||
      tok.ident === "type" ||
      tok.ident === "const" ||
      tok.ident === "static" ||
      tok.ident === "fn" ||
      tok.ident === "mod")
  ) {
    let namePos = skipRustTrivia(rawArgs, tok.end, rawArgs.length);
    if (tok.ident === "static") {
      const maybeRefOrMut = readRustIdent(rawArgs, namePos, rawArgs.length);
      if (maybeRefOrMut !== undefined && (maybeRefOrMut.ident === "ref" || maybeRefOrMut.ident === "mut")) {
        namePos = skipRustTrivia(rawArgs, maybeRefOrMut.end, rawArgs.length);
      }
    }
    const nameTok = readRustIdent(rawArgs, namePos, rawArgs.length);
    return nameTok !== undefined ? nameTok.ident : undefined;
  }
  // Positional first identifier form: `MetablockDiskStartPos, ...` or `ExternalId`
  const after = skipRustTrivia(rawArgs, tok.end, rawArgs.length);
  const nextCh = rawArgs[after];
  if (nextCh !== "!" && (nextCh === undefined || /[,;:=({<]/.test(nextCh))) {
    return tok.ident;
  }
  return undefined;
}

function collectMacroRulesDefinitions(
  text: string,
  startPos: number,
  endPos: number,
  lineStarts: readonly number[],
  containers: readonly string[],
  targetName: string,
  out: RustMacroRulesDef[],
): void {
  let pos = startPos;
  while (pos < endPos) {
    const { pos: itemStart } = skipTriviaAndAttributes(text, pos, endPos);
    if (itemStart >= endPos) {
      break;
    }
    const prefix = consumeRustItemPrefix(text, itemStart, endPos);
    const kwTok = readRustIdent(text, prefix.pos, endPos);

    if (!prefix.hasPrefix && kwTok !== undefined && !kwTok.isRaw && kwTok.ident === "macro_rules") {
      const mac = matchMacroInvocation(text, itemStart, endPos);
      if (mac !== undefined && mac.isMacroRules) {
        if (mac.ruleDefName === targetName) {
          out.push({
            macroName: targetName,
            startLine0: lineIndexAt(lineStarts, itemStart),
            endLine0: lineIndexAt(lineStarts, mac.stmtEndPos),
            bodyStart: mac.openPos + 1,
            bodyEnd: Math.max(mac.openPos + 1, mac.closeEnd - 1),
            containers: [...containers],
          });
        }
        pos = Math.max(itemStart + 1, mac.nextPos);
        continue;
      }
    }

    if (kwTok !== undefined && !kwTok.isRaw) {
      if (kwTok.ident === "mod") {
        const namePos = skipRustTrivia(text, kwTok.end, endPos);
        const nameTok = readRustIdent(text, namePos, endPos);
        if (nameTok !== undefined) {
          const afterName = skipRustTrivia(text, nameTok.end, endPos);
          if (text[afterName] === ";") {
            pos = afterName + 1;
            continue;
          }
          if (text[afterName] === "{") {
            const closeEnd = skipRustDelimited(text, afterName, "{", "}", endPos);
            collectMacroRulesDefinitions(
              text,
              afterName + 1,
              Math.max(afterName + 1, closeEnd - 1),
              lineStarts,
              [...containers, nameTok.ident],
              targetName,
              out,
            );
            pos = Math.max(itemStart + 1, closeEnd);
            continue;
          }
        }
      }
      if (
        kwTok.ident === "fn" ||
        kwTok.ident === "struct" ||
        kwTok.ident === "enum" ||
        kwTok.ident === "union" ||
        kwTok.ident === "trait" ||
        kwTok.ident === "impl" ||
        kwTok.ident === "extern"
      ) {
        const stop = scanUntilBraceOrSemi(text, kwTok.end, endPos, true);
        pos =
          stop.kind === "brace"
            ? skipRustDelimited(text, stop.pos, "{", "}", endPos)
            : stop.kind === "semi"
              ? stop.pos + 1
              : endPos;
        continue;
      }
      if (kwTok.ident === "use" || kwTok.ident === "type" || kwTok.ident === "const" || kwTok.ident === "static") {
        const stop = scanUntilBraceOrSemi(text, kwTok.end, endPos, false);
        pos = stop.kind === "semi" ? stop.pos + 1 : endPos;
        continue;
      }
    }

    if (!prefix.hasPrefix) {
      const mac = matchMacroInvocation(text, itemStart, endPos);
      if (mac !== undefined) {
        pos = Math.max(itemStart + 1, mac.nextPos);
        continue;
      }
    }

    const ch = text[itemStart];
    if (ch === "{") {
      pos = skipRustDelimited(text, itemStart, "{", "}", endPos);
    } else if (ch === "(") {
      pos = skipRustDelimited(text, itemStart, "(", ")", endPos);
    } else if (ch === "[") {
      pos = skipRustDelimited(text, itemStart, "[", "]", endPos);
    } else if (ch === ";") {
      pos = itemStart + 1;
    } else if (kwTok !== undefined && kwTok.end > itemStart) {
      pos = kwTok.end;
    } else {
      pos = itemStart + 1;
    }
  }
}

/** Find all same-file `macro_rules! <macroName>` definitions (at file top level
 *  or inside inline `mod` blocks, ignoring comments, strings, and fn bodies). */
export function findRustMacroRulesDefinitions(
  lines: readonly string[],
  macroName: string,
): RustMacroRulesDef[] {
  if (lines.length === 0 || macroName.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  if (!text.includes("macro_rules")) {
    return [];
  }
  const lineStarts = buildLineStarts(lines);
  const out: RustMacroRulesDef[] = [];
  collectMacroRulesDefinitions(text, 0, text.length, lineStarts, [], macroName, out);
  return out;
}

/** Search a `macro_rules!` definition body for a concrete `fn <fnName>(...)`
 *  or `fn <fnName><...>(...)` declaration (ignoring comments, strings, raw
 *  strings, char literals, and metavariables). Returns the 0-based line of
 *  `fn <fnName>`, or `undefined` when absent. */
export function findRustFnInMacroRulesBody(
  lines: readonly string[],
  def: RustMacroRulesDef,
  fnName: string,
): number | undefined {
  if (lines.length === 0 || fnName.length === 0) {
    return undefined;
  }
  const text = lines.join("\n");
  const lineStarts = buildLineStarts(lines);
  let i = def.bodyStart;
  const limit = Math.min(text.length, def.bodyEnd);

  while (i < limit) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && i + 1 < limit && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 || nl >= limit ? limit : nl + 1;
      continue;
    }
    if (ch === "/" && i + 1 < limit && text[i + 1] === "*") {
      i = Math.min(limit, skipRustBlockComment(text, i));
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const strEnd = skipRustPrefixedString(text, i);
      if (strEnd >= 0) {
        i = Math.min(limit, strEnd);
        continue;
      }
      const bCharEnd = skipRustCharOrByteChar(text, i);
      if (bCharEnd >= 0) {
        i = Math.min(limit, bCharEnd);
        continue;
      }
    }
    if (ch === '"') {
      i = Math.min(limit, skipRustString(text, i));
      continue;
    }
    if (ch === "'") {
      const charEnd = skipRustCharOrByteChar(text, i);
      if (charEnd >= 0) {
        i = Math.min(limit, charEnd);
        continue;
      }
    }

    const tok = readRustIdent(text, i, limit);
    if (tok !== undefined) {
      if (!tok.isRaw && tok.ident === "fn") {
        // Reject `::fn`, `.fn`, `$x:fn`.
        const prevCh = i > def.bodyStart ? text[i - 1] : undefined;
        if (prevCh !== ":" && prevCh !== "." && prevCh !== "$") {
          const namePos = skipRustTrivia(text, tok.end, limit);
          const nameTok = readRustIdent(text, namePos, limit);
          if (nameTok !== undefined && nameTok.ident === fnName) {
            const afterName = skipRustTrivia(text, nameTok.end, limit);
            if (afterName < limit && (text[afterName] === "(" || text[afterName] === "<")) {
              return lineIndexAt(lineStarts, nameTok.start);
            }
          }
        }
      }
      i = tok.end;
      continue;
    }
    i += 1;
  }

  return undefined;
}
