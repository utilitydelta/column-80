/**
 * Pure, cycle-free 5-language test-site and test-file classifiers shared
 * between `addressing.ts` (`--no-tests` ambiguity tie-breaking) and
 * `callersCore.ts` / `refsCore.ts` / `findCore.ts` / `rustFeatures.ts`.
 */
import * as path from "path";
import { classifyTestNode } from "../core/testClassify";
import { skipCSharpStringOrChar } from "../core/csharpLex";
import { canonicalRoot } from "./paths";

export interface LineSpan0 {
  startLine0: number;
  endLine0: number;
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

const RUST_ANGLE_INVALID_KEYWORDS = new Set([
  "let",
  "if",
  "else",
  "match",
  "while",
  "loop",
  "return",
  "break",
  "continue",
  "mod",
  "use",
  "struct",
  "enum",
  "trait",
  "impl",
]);

/** Bounded angle-bracket skipper for `#[cfg(test)]` / `#[cfg(feature)]`
 *  fields, turbofish paths, and expression statements. Skips balanced generics
 *  (`HashMap<K, V>`, `Arr<{ CAP }, T>`) and returns `-1` if `<` cannot be a
 *  generic argument list (`<=`, `<<`, `=>`, `;`, unmatched `)`/`]`/`}`,
 *  `&&`/`||`/`==`/`!=`, statement keywords, `>=`/`>>`/unary/block comparison
 *  followers after `>`, non-const `{`, or EOF before balancing) so a comparison
 *  operator never swallows across arms. */
export function skipRustAngleBracketsSafe(text: string, openIdx: number): number {
  if (text[openIdx] !== "<" || text[openIdx + 1] === "=" || text[openIdx + 1] === "<") {
    return -1;
  }
  let p = openIdx - 1;
  while (p >= 0 && /\s/.test(text[p])) {
    p -= 1;
  }
  if (p >= 0) {
    const prevCh = text[p];
    // Reject tokens that can precede `<` only as a comparison operator, never
    // as a generic argument list or leading `<Type as Trait>::...` path.
    // Deliberately allow `]` and `}` because `#[cfg(...)]\n<T as U>::f()` has `]` before `<`.
    if (prevCh === ")" || prevCh === '"' || prevCh === "'") {
      return -1;
    }
    if (/[A-Za-z0-9_]/.test(prevCh)) {
      let tokStart = p;
      while (tokStart > 0 && /[A-Za-z0-9_]/.test(text[tokStart - 1])) {
        tokStart -= 1;
      }
      if (/[0-9]/.test(text[tokStart])) {
        return -1;
      }
    }
  }
  const hasTurbofish = p >= 1 && text[p] === ":" && text[p - 1] === ":";

  let depth = 1;
  let i = openIdx + 1;
  let prevNonWs = "<";
  while (i < text.length && depth > 0) {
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
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        i = end;
        prevNonWs = '"';
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(text, i);
      prevNonWs = '"';
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        prevNonWs = "'";
        continue;
      }
    }
    if (ch === "(") {
      i = skipRustDelimited(text, i, "(", ")");
      prevNonWs = ")";
      continue;
    }
    if (ch === "[") {
      i = skipRustDelimited(text, i, "[", "]");
      prevNonWs = "]";
      continue;
    }
    if (ch === "{") {
      if (prevNonWs === "<" || prevNonWs === "," || prevNonWs === "=") {
        i = skipRustDelimited(text, i, "{", "}");
        prevNonWs = "}";
        continue;
      }
      return -1;
    }
    if (ch === ";" || ch === ")" || ch === "]" || ch === "}") {
      return -1;
    }
    if (ch === "=" && text[i + 1] === ">") {
      return -1;
    }
    if (
      (ch === "&" && text[i + 1] === "&") ||
      (ch === "|" && text[i + 1] === "|") ||
      (ch === "=" && text[i + 1] === "=") ||
      (ch === "!" && text[i + 1] === "=") ||
      (ch === "<" && (text[i + 1] === "=" || text[i + 1] === "<")) ||
      ((ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "&" || ch === "|" || ch === "^") &&
        text[i + 1] === "=")
    ) {
      return -1;
    }
    if (ch === "-" && text[i + 1] === ">") {
      i += 2;
      prevNonWs = ">";
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      if (RUST_ANGLE_INVALID_KEYWORDS.has(text.slice(i, j))) {
        return -1;
      }
      prevNonWs = text[j - 1];
      i = j;
      continue;
    }
    if (ch === "<") depth += 1;
    else if (ch === ">") depth -= 1;
    prevNonWs = ch;
    i += 1;
  }
  if (depth !== 0) {
    return -1;
  }
  if (text[i] === "=" || text[i] === ">") {
    return -1;
  }
  let q = i;
  while (q < text.length) {
    if (/\s/.test(text[q])) {
      q += 1;
      continue;
    }
    if (text[q] === "/" && text[q + 1] === "/") {
      const nl = text.indexOf("\n", q + 2);
      q = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (text[q] === "/" && text[q + 1] === "*") {
      q = skipRustBlockComment(text, q);
      continue;
    }
    break;
  }
  if (q < text.length) {
    const nextCh = text[q];
    if (/[0-9"'!*&<]/.test(nextCh)) {
      return -1;
    }
    if (nextCh === "-" && text[q + 1] !== ">") {
      return -1;
    }
    if ((nextCh === "(" || nextCh === "{" || nextCh === "[") && !hasTurbofish) {
      return -1;
    }
    if (/[A-Za-z_]/.test(nextCh)) {
      let j = q + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      const nextWord = text.slice(q, j);
      if (nextWord !== "as" && nextWord !== "where") {
        return -1;
      }
    }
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

/** True when a Rust `cfg(...)` predicate unconditionally requires `test`
 *  (handles bare `test` and arbitrarily nested `all(...)`, while rejecting
 *  `not(...)`, `any(...)`, and `not(test)` inside `all(...)`). */
export function isRustCfgTestPredicate(rawExpr: string): boolean {
  const expr = stripRustCommentsInExpr(rawExpr).trim();
  if (expr === "test") {
    return true;
  }
  const allMatch = /^all\s*\(([\s\S]*)\)$/.exec(expr);
  if (allMatch === null) {
    return false;
  }
  const body = allMatch[1];
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(body, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(body, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 0) {
        return false;
      }
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  if (depth !== 0) {
    return false;
  }
  parts.push(body.slice(start));
  return parts.some((part) => isRustCfgTestPredicate(part));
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
  return isRustCfgTestPredicate(cfgMatch[1]);
}

const RUST_TEST_ATTR_RE = /^#\s*\[\s*(?:::\s*)?(?:[A-Za-z_]\w*\s*::\s*)*(?:test|test_case)\s*(?:\]|\()/;

function isRustTestAttr(rawAttr: string): boolean {
  return RUST_TEST_ATTR_RE.test(stripRustCommentsInExpr(rawAttr).trim());
}

const RUST_CFG_TEST_BLOCK_ITEMS = new Set(["mod", "impl", "fn", "trait"]);
const RUST_CFG_TEST_ALL_BRACE_ITEMS = new Set(["mod", "impl", "fn", "trait", "struct", "enum", "union", "macro_rules"]);
const RUST_CFG_TEST_SEMI_ITEMS = new Set(["static", "type", "use", "let"]);
const RUST_CFG_TEST_MODIFIERS = new Set(["pub", "unsafe", "async", "const", "default", "extern"]);

export function scanRustTestSpans(
  lines: readonly string[],
  includeTestAttrFns: boolean,
  includeAllCfgTestItems = false,
): LineSpan0[] {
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
  let pendingCfgStartLine0 = -1;
  let pendingCfgSawConst = false;
  let pendingCfgSawExtern = false;
  let pendingTestFnDepth = -1;
  let awaitingDepth = -1;
  let awaitingKind: "none" | "brace-or-semi" | "brace-semi-or-comma" | "semi" = "none";
  let awaitingStartLine0 = -1;
  let awaitingLastLine0 = -1;
  let awaitingEmitOnSemi = false;

  const clearPendingCfg = (): void => {
    pendingCfgTestDepth = -1;
    pendingCfgStartLine0 = -1;
    pendingCfgSawConst = false;
    pendingCfgSawExtern = false;
  };

  const clearAwaiting = (): void => {
    awaitingDepth = -1;
    awaitingKind = "none";
    awaitingStartLine0 = -1;
    awaitingLastLine0 = -1;
    awaitingEmitOnSemi = false;
  };

  const markAwaitingToken = (): void => {
    if (awaitingDepth === braceDepth && awaitingKind !== "none") {
      awaitingLastLine0 = line0;
    }
  };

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
        markAwaitingToken();
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(text, i);
      line0 += countNewlines(i, end);
      markAwaitingToken();
      i = end;
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        markAwaitingToken();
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
          pendingCfgStartLine0 = -1;
          pendingCfgSawConst = false;
          pendingCfgSawExtern = false;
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
          clearPendingCfg();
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
    if (
      ch === "(" &&
      (pendingCfgTestDepth === braceDepth ||
        pendingTestFnDepth === braceDepth ||
        (awaitingDepth === braceDepth && awaitingKind !== "none"))
    ) {
      const end = skipRustDelimited(text, i, "(", ")");
      line0 += countNewlines(i, end);
      markAwaitingToken();
      i = end;
      continue;
    }
    if (ch === "[" && awaitingDepth === braceDepth && awaitingKind !== "none") {
      const end = skipRustDelimited(text, i, "[", "]");
      line0 += countNewlines(i, end);
      markAwaitingToken();
      i = end;
      continue;
    }
    if (ch === "<") {
      if (awaitingDepth === braceDepth && awaitingKind === "brace-or-semi") {
        const end = skipRustAngleBrackets(text, i);
        line0 += countNewlines(i, end);
        markAwaitingToken();
        i = end;
        continue;
      }
      if (
        (awaitingDepth === braceDepth && awaitingKind === "brace-semi-or-comma") ||
        (includeAllCfgTestItems && pendingCfgTestDepth === braceDepth)
      ) {
        const end = skipRustAngleBracketsSafe(text, i);
        if (end > i) {
          line0 += countNewlines(i, end);
          markAwaitingToken();
          i = end;
          continue;
        }
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      if (ch === "r" && text[i + 1] === "#" && /[A-Za-z_]/.test(text[i + 2] ?? "")) {
        j = i + 3;
      }
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      const word = text.slice(i, j);
      if (awaitingDepth !== braceDepth) {
        if (pendingCfgTestDepth === braceDepth) {
          const itemStart = pendingCfgStartLine0 >= 0 ? pendingCfgStartLine0 : line0;
          if (pendingCfgSawExtern) {
            if (word === "fn") {
              awaitingDepth = braceDepth;
              awaitingKind = "brace-or-semi";
              awaitingStartLine0 = itemStart;
              awaitingLastLine0 = line0;
              awaitingEmitOnSemi = includeAllCfgTestItems;
              clearPendingCfg();
            } else if (includeAllCfgTestItems && word === "crate") {
              awaitingDepth = braceDepth;
              awaitingKind = "semi";
              awaitingStartLine0 = itemStart;
              awaitingLastLine0 = line0;
              awaitingEmitOnSemi = true;
              clearPendingCfg();
            } else {
              clearPendingCfg();
            }
          } else if (pendingCfgSawConst) {
            if (word === "fn" || word === "trait" || word === "impl") {
              awaitingDepth = braceDepth;
              awaitingKind = "brace-or-semi";
              awaitingStartLine0 = itemStart;
              awaitingLastLine0 = line0;
              awaitingEmitOnSemi = includeAllCfgTestItems;
              clearPendingCfg();
            } else if (word === "unsafe" || word === "async" || word === "default") {
              // Keep `pendingCfgSawConst` for `const unsafe fn` etc.
            } else if (word === "extern") {
              pendingCfgSawExtern = true;
            } else if (includeAllCfgTestItems) {
              awaitingDepth = braceDepth;
              awaitingKind = "semi";
              awaitingStartLine0 = itemStart;
              awaitingLastLine0 = line0;
              awaitingEmitOnSemi = true;
              clearPendingCfg();
            } else {
              clearPendingCfg();
            }
          } else {
            const braceItems = includeAllCfgTestItems ? RUST_CFG_TEST_ALL_BRACE_ITEMS : RUST_CFG_TEST_BLOCK_ITEMS;
            if (braceItems.has(word)) {
              awaitingDepth = braceDepth;
              awaitingKind = "brace-or-semi";
              awaitingStartLine0 = itemStart;
              awaitingLastLine0 = line0;
              awaitingEmitOnSemi = includeAllCfgTestItems;
              clearPendingCfg();
            } else if (includeAllCfgTestItems && RUST_CFG_TEST_SEMI_ITEMS.has(word)) {
              awaitingDepth = braceDepth;
              awaitingKind = "semi";
              awaitingStartLine0 = itemStart;
              awaitingLastLine0 = line0;
              awaitingEmitOnSemi = true;
              clearPendingCfg();
            } else if (word === "const") {
              if (pendingCfgStartLine0 < 0) {
                pendingCfgStartLine0 = line0;
              }
              pendingCfgSawConst = true;
            } else if (word === "extern") {
              if (pendingCfgStartLine0 < 0) {
                pendingCfgStartLine0 = line0;
              }
              pendingCfgSawExtern = true;
            } else if (RUST_CFG_TEST_MODIFIERS.has(word)) {
              if (pendingCfgStartLine0 < 0) {
                pendingCfgStartLine0 = line0;
              }
            } else if (includeAllCfgTestItems) {
              let probe = j;
              while (probe < text.length && /\s/.test(text[probe])) {
                probe += 1;
              }
              if (text[probe] === ":" && text[probe + 1] === ":") {
                if (pendingCfgStartLine0 < 0) {
                  pendingCfgStartLine0 = line0;
                }
              } else {
                awaitingDepth = braceDepth;
                awaitingKind = "brace-semi-or-comma";
                awaitingStartLine0 = itemStart;
                awaitingLastLine0 = line0;
                awaitingEmitOnSemi = true;
                clearPendingCfg();
              }
            } else {
              clearPendingCfg();
            }
          }
        }
        if (pendingTestFnDepth === braceDepth) {
          if (word === "fn") {
            awaitingDepth = braceDepth;
            awaitingKind = "brace-or-semi";
            awaitingStartLine0 = line0;
            awaitingLastLine0 = line0;
            awaitingEmitOnSemi = false;
            pendingTestFnDepth = -1;
          } else if (!RUST_CFG_TEST_MODIFIERS.has(word)) {
            pendingTestFnDepth = -1;
          }
        }
      } else {
        markAwaitingToken();
      }
      i = j;
      continue;
    }
    if (ch === "{") {
      blockStartLineByDepth.push(line0);
      if (
        awaitingDepth === braceDepth &&
        (awaitingKind === "brace-or-semi" || awaitingKind === "brace-semi-or-comma")
      ) {
        openSpans.push({ startLine0: awaitingStartLine0 >= 0 ? awaitingStartLine0 : line0, depth: braceDepth });
        clearAwaiting();
        clearPendingCfg();
        pendingTestFnDepth = -1;
      } else if (includeAllCfgTestItems && pendingCfgTestDepth === braceDepth) {
        openSpans.push({ startLine0: pendingCfgStartLine0 >= 0 ? pendingCfgStartLine0 : line0, depth: braceDepth });
        clearPendingCfg();
        pendingTestFnDepth = -1;
      } else if (awaitingKind !== "semi") {
        if (pendingCfgTestDepth === braceDepth) {
          clearPendingCfg();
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
      if (awaitingDepth > braceDepth) {
        if ((awaitingKind === "semi" || awaitingKind === "brace-semi-or-comma") && awaitingStartLine0 >= 0) {
          spans.push({ startLine0: awaitingStartLine0, endLine0: awaitingLastLine0 >= 0 ? awaitingLastLine0 : line0 });
        }
        clearAwaiting();
      }
      if (pendingCfgTestDepth >= braceDepth) {
        clearPendingCfg();
      }
      if (pendingTestFnDepth >= braceDepth) {
        pendingTestFnDepth = -1;
      }
      i += 1;
      continue;
    }
    if (ch === ",") {
      if (awaitingDepth === braceDepth && awaitingKind === "brace-semi-or-comma") {
        if (awaitingStartLine0 >= 0) {
          spans.push({ startLine0: awaitingStartLine0, endLine0: line0 });
        }
        clearAwaiting();
      }
      if (pendingCfgTestDepth === braceDepth) {
        clearPendingCfg();
      }
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "]") {
      if (awaitingDepth === braceDepth && awaitingKind === "brace-semi-or-comma") {
        if (awaitingStartLine0 >= 0) {
          spans.push({ startLine0: awaitingStartLine0, endLine0: line0 });
        }
        clearAwaiting();
      }
      if (pendingCfgTestDepth === braceDepth) {
        clearPendingCfg();
      }
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (awaitingDepth === braceDepth && awaitingKind !== "none") {
        if (awaitingEmitOnSemi && awaitingStartLine0 >= 0) {
          spans.push({ startLine0: awaitingStartLine0, endLine0: line0 });
        }
        clearAwaiting();
      }
      if (pendingCfgTestDepth === braceDepth) {
        clearPendingCfg();
      }
      if (pendingTestFnDepth === braceDepth) {
        pendingTestFnDepth = -1;
      }
      i += 1;
      continue;
    }
    markAwaitingToken();
    i += 1;
  }
  while (openSpans.length > 0) {
    const popped = openSpans.pop()!;
    spans.push({ startLine0: popped.startLine0, endLine0: lines.length - 1 });
  }
  if ((awaitingKind === "semi" || awaitingKind === "brace-semi-or-comma") && awaitingStartLine0 >= 0) {
    spans.push({
      startLine0: awaitingStartLine0,
      endLine0: awaitingLastLine0 >= 0 ? awaitingLastLine0 : lines.length - 1,
    });
  }
  return spans;
}

/** Locate all 0-based inclusive line spans of `#[cfg(test)]` (`mod`, `impl`,
 *  `fn`, `trait`) and inner `#![cfg(test)]` blocks in a Rust source file using
 *  brace-balanced lexical scanning. */
export function findRustCfgTestModSpans(lines: readonly string[]): LineSpan0[] {
  return scanRustTestSpans(lines, false, false);
}

function isTsLikeLanguage(languageId: string): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

export function isTestFilePath(
  languageId: string,
  filePath: string,
  workspaceRoot: string,
  inWorkspace: boolean,
): boolean {
  // Scope directory-segment checks to workspace-relative segments when inside
  // the workspace so ancestor folders above `workspaceRoot` (e.g. `/tmp/test/...`)
  // never falsely classify production files as tests.
  const scopedPosix = inWorkspace
    ? path.relative(canonicalRoot(workspaceRoot), canonicalRoot(filePath)).split(path.sep).join("/")
    : filePath.split(path.sep).join("/");
  const base = path.basename(filePath);
  const dirSegments = scopedPosix.split("/").slice(0, -1);

  if (languageId === "rust") {
    return dirSegments.includes("tests") || base === "tests.rs" || /_tests?\.rs$/i.test(base);
  }
  if (languageId === "go") {
    return /_test\.go$/i.test(base);
  }
  if (isTsLikeLanguage(languageId)) {
    return (
      /(?:^|\/)(?:__tests__|tests?|specs?)\//i.test(scopedPosix) ||
      /[._](?:test|spec)\.[cm]?[jt]sx?$/i.test(base)
    );
  }
  if (languageId === "python") {
    return (
      /(?:^|\/)tests?\//i.test(scopedPosix) ||
      /^test_.*\.py$/i.test(base) ||
      /_tests?\.py$/i.test(base) ||
      /^conftest\.py$/i.test(base)
    );
  }
  if (languageId === "csharp") {
    return (
      dirSegments.some(
        (seg) => /(?:^|[._-])(?:tests?|specs?)$/i.test(seg) || /(?:Tests?|Specs?)$/.test(seg),
      ) ||
      /(?:^|[._-])(?:tests?|specs?)\.cs$/i.test(base) ||
      /(?:Tests?|Specs?)\.cs$/.test(base)
    );
  }
  return false;
}

/** True when a symbol query explicitly names a test container segment (e.g.
 *  `tests::new`, `mod_a::tests::helper`, `OrderTests.Create`, `FooSpec.Run`),
 *  so `--no-tests` tie-breaking never suppresses an explicit test target. */
export function queryNamesTestContainer(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const parts = trimmed.split(/::|\./);
  if (parts.length <= 1) {
    return false;
  }
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i].replace(/<[^>]*>/g, "").trim();
    if (seg.length === 0) {
      continue;
    }
    if (
      /^(?:__tests__|tests?|specs?)$/i.test(seg) ||
      /(?:^|[._-])(?:tests?|specs?)$/i.test(seg) ||
      /(?:Tests?|Specs?)$/.test(seg)
    ) {
      return true;
    }
  }
  return false;
}

/** Skip a single C# `[Attribute(...)]` bracket block starting at `openIdx` (`[`),
 *  treating C# strings/chars, line/block comments, and nested `[...]` / `(...)` /
 *  `{...}` inside attribute arguments atomically so array initializers such as
 *  `[InlineData(new[] { 1, 2 })]` never expose `{` to the enclosing method scanner. */
function skipCSharpAttributeBlock(text: string, openIdx: number): number {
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
      const close = text.indexOf("*/", i + 2);
      i = close >= 0 ? close + 2 : text.length;
      continue;
    }
    const strEnd = skipCSharpStringOrChar(text, i);
    if (strEnd > i) {
      i = strEnd;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
    i += 1;
  }
  return i;
}

function scrubAndSplitCSharpAttributeList(rawAttr: string): string[] {
  if (!rawAttr.startsWith("[") || !rawAttr.endsWith("]")) {
    return [];
  }
  const inner = rawAttr.slice(1, -1);
  // Scrub comments and string/char literals inside the attribute list so commas
  // or `[Fact]` inside arguments like `[DisplayName("a, Fact")]` cannot match.
  const chars = inner.split("");
  let k = 0;
  while (k < inner.length) {
    const ch = inner[k];
    if (ch === "/" && inner[k + 1] === "/") {
      const nl = inner.indexOf("\n", k + 2);
      const end = nl < 0 ? inner.length : nl;
      for (let p = k; p < end; p++) chars[p] = " ";
      k = end;
      continue;
    }
    if (ch === "/" && inner[k + 1] === "*") {
      const close = inner.indexOf("*/", k + 2);
      const end = close >= 0 ? close + 2 : inner.length;
      for (let p = k; p < end; p++) {
        if (chars[p] !== "\n") chars[p] = " ";
      }
      k = end;
      continue;
    }
    const strEnd = skipCSharpStringOrChar(inner, k);
    if (strEnd > k) {
      for (let p = k; p < strEnd; p++) {
        if (chars[p] !== "\n") chars[p] = " ";
      }
      k = strEnd;
      continue;
    }
    k += 1;
  }
  const clean = chars.join("");

  const items: string[] = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let segStart = 0;
  for (let i = 0; i <= clean.length; i++) {
    const ch = clean[i] ?? ",";
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
    else if (ch === "<" && paren === 0 && bracket === 0 && brace === 0) angle += 1;
    else if (ch === ">" && paren === 0 && bracket === 0 && brace === 0 && angle > 0) angle -= 1;
    else if (ch === "," && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      const item = clean.slice(segStart, i).trim();
      segStart = i + 1;
      if (item.length > 0) {
        items.push(item);
      }
    }
  }
  return items;
}

const CS_TEST_CLASS_ATTR_RE =
  /^(?:[A-Za-z_]\w*\s*\.\s*)*(?:TestClass|TestFixture)(?:Attribute)?\s*(?:\(|$)/;

function isCSharpTestClassAttributeBlock(rawAttr: string): boolean {
  for (const rawItem of scrubAndSplitCSharpAttributeList(rawAttr)) {
    let item = rawItem;
    const targetMatch = /^([A-Za-z_]\w*)\s*:\s*/.exec(item);
    if (targetMatch !== null) {
      if (targetMatch[1] !== "type") {
        continue;
      }
      item = item.slice(targetMatch[0].length).trim();
    }
    item = item.replace(/^global\s*::\s*/, "").replace(/\s+/g, " ");
    if (CS_TEST_CLASS_ATTR_RE.test(item)) {
      return true;
    }
  }
  return false;
}

/** True when a real leading C# `[...]` attribute block contains any test
 *  attribute recognized by read-only `classifyTestNode("csharp", ...)`, after
 *  scrubbing comments and string/char literals inside the attribute list and
 *  splitting top-level comma-separated attributes (e.g. `[Trait("k","v"), Fact]`). */
function isCSharpTestAttributeBlock(rawAttr: string, filePath: string): boolean {
  for (const rawItem of scrubAndSplitCSharpAttributeList(rawAttr)) {
    let item = rawItem;
    // Accept optional `method:` target specifier; reject non-method targets
    // (`assembly:`, `return:`, `param:`, `field:`, `type:`, `module:`).
    const targetMatch = /^([A-Za-z_]\w*)\s*:\s*/.exec(item);
    if (targetMatch !== null) {
      if (targetMatch[1] !== "method") {
        continue;
      }
      item = item.slice(targetMatch[0].length).trim();
    }
    item = item.replace(/^global\s*::\s*/, "").replace(/\s+/g, " ");
    if (
      classifyTestNode("csharp", {
        name: "",
        filePath,
        lines: [`[${item}]`],
        rangeStartLine: 0,
        selectionStartLine: 0,
      }) === "test"
    ) {
      return true;
    }
  }
  return false;
}

const CSHARP_LIST_PATTERN_FOLLOWERS = new Set(["when", "or", "and", "is"]);

function peekNextCSharpCodeToken(text: string, start: number): { ch: string; word: string } {
  let p = start;
  let atLineStart = start > 0 && text[start - 1] === "\n";
  while (p < text.length) {
    const c = text[p];
    if (c === "\n") {
      atLineStart = true;
      p += 1;
      continue;
    }
    if (/\s/.test(c)) {
      p += 1;
      continue;
    }
    if (atLineStart && c === "#") {
      const nl = text.indexOf("\n", p + 1);
      if (nl < 0) return { ch: "", word: "" };
      atLineStart = true;
      p = nl + 1;
      continue;
    }
    atLineStart = false;
    if (c === "/" && text[p + 1] === "/") {
      const nl = text.indexOf("\n", p + 2);
      if (nl < 0) return { ch: "", word: "" };
      atLineStart = true;
      p = nl + 1;
      continue;
    }
    if (c === "/" && text[p + 1] === "*") {
      const close = text.indexOf("*/", p + 2);
      if (close < 0) return { ch: "", word: "" };
      p = close + 2;
      continue;
    }
    let word = "";
    if (/[A-Za-z_]/.test(c)) {
      let j = p + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      word = text.slice(p, j);
    }
    return { ch: c, word };
  }
  return { ch: "", word: "" };
}

/** Locate 0-based inclusive line spans of C# test-attributed methods (both
 *  block-bodied and expression-bodied) and `[TestClass]`/`[TestFixture]` class
 *  bodies using brace-balanced lexical scanning paired with read-only
 *  `classifyTestNode("csharp", ...)`.
 *
 *  Only leading declaration `[...]` attributes (never strings, comments, array
 *  ranks `int[]`, indexers `arr[Test]`/`map[Fact]`, or C# 11 list patterns
 *  `[Fact] when ... =>` / `[Test] or [Fact] =>`) trigger test status;
 *  attribute arguments containing `{ ... }` (e.g. `[InlineData(new[] { 1, 2 })]`)
 *  are scanned atomically; and multi-line expression-bodied test methods (`=>`)
 *  require a balanced parameter list `(...)` before `=>` and stay open across
 *  nested `{ ... }` object/collection initializers and lambdas until their
 *  matching top-level `;`. */
export function findCSharpTestMethodSpans(lines: readonly string[], filePath: string): LineSpan0[] {
  if (lines.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  const spans: LineSpan0[] = [];
  const openTestSpans: Array<{ startLine0: number; depth: number }> = [];
  let exprTestSpan: { startLine0: number; baseBraceDepth: number } | undefined;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let line0 = 0;
  let atLineStart = true;
  let atDeclStart = true;
  let declStartLine0 = -1;
  let declHasTestAttr = false;
  let declHasTestClassAttr = false;
  let declSawParams = false;

  const countNewlines = (from: number, to: number): number => {
    let n = 0;
    for (let k = from; k < to; k++) {
      if (text[k] === "\n") n += 1;
    }
    return n;
  };

  const resetDecl = (): void => {
    atDeclStart = true;
    declStartLine0 = -1;
    declHasTestAttr = false;
    declHasTestClassAttr = false;
    declSawParams = false;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") {
      line0 += 1;
      atLineStart = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    // Preprocessor directive lines (`#region`, `#pragma`, `#if`, `#nullable`, ...):
    // ignore without disturbing `atDeclStart` or pending leading attributes.
    if (atLineStart && ch === "#") {
      const nl = text.indexOf("\n", i + 1);
      if (nl < 0) {
        break;
      }
      line0 += 1;
      atLineStart = true;
      i = nl + 1;
      continue;
    }
    atLineStart = false;

    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      line0 += 1;
      atLineStart = true;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      const end = close >= 0 ? close + 2 : text.length;
      const nlCount = countNewlines(i, end);
      line0 += nlCount;
      i = end;
      continue;
    }
    const strEnd = skipCSharpStringOrChar(text, i);
    if (strEnd > i) {
      if (exprTestSpan === undefined && parenDepth === 0 && bracketDepth === 0) {
        atDeclStart = false;
        if (declStartLine0 < 0) {
          declStartLine0 = line0;
        }
      }
      line0 += countNewlines(i, strEnd);
      i = strEnd;
      continue;
    }

    // Real leading declaration `[Attribute(...)]` list (only when at declaration
    // head outside parens/brackets and not inside an expression body).
    if (ch === "[" && atDeclStart && exprTestSpan === undefined && parenDepth === 0 && bracketDepth === 0) {
      const attrEnd = skipCSharpAttributeBlock(text, i);
      const nextToken = peekNextCSharpCodeToken(text, attrEnd);
      const nextCodeChar = nextToken.ch;
      // C# 6+ dictionary/index initializer (`[Key] = expr`), C# 11 list pattern
      // (`[Fact] => expr`, `[Fact] when ... =>`, `[Test] or [Fact] =>`,
      // `[Fact] and [...] =>`, `[Fact] is ...`), or C# 12 collection expression
      // (`[Fact],` / `[Fact]}`) — never a declaration attribute list.
      if (
        nextCodeChar === "=" ||
        nextCodeChar === "," ||
        nextCodeChar === ";" ||
        nextCodeChar === "}" ||
        nextCodeChar === ")" ||
        nextCodeChar === "]" ||
        CSHARP_LIST_PATTERN_FOLLOWERS.has(nextToken.word)
      ) {
        atDeclStart = false;
        if (declStartLine0 < 0) {
          declStartLine0 = line0;
        }
        line0 += countNewlines(i, attrEnd);
        i = attrEnd;
        continue;
      }
      if (declStartLine0 < 0) {
        declStartLine0 = line0;
      }
      if (openTestSpans.length === 0) {
        const rawAttr = text.slice(i, attrEnd);
        if (isCSharpTestAttributeBlock(rawAttr, filePath)) {
          declHasTestAttr = true;
        } else if (isCSharpTestClassAttributeBlock(rawAttr)) {
          declHasTestClassAttr = true;
        }
      }
      line0 += countNewlines(i, attrEnd);
      i = attrEnd;
      continue;
    }

    if (ch === "(") {
      if (exprTestSpan === undefined && parenDepth === 0 && bracketDepth === 0) {
        atDeclStart = false;
        if (declStartLine0 < 0) {
          declStartLine0 = line0;
        }
      }
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) {
        parenDepth -= 1;
        if (parenDepth === 0 && exprTestSpan === undefined && bracketDepth === 0) {
          declSawParams = true;
        }
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      if (exprTestSpan === undefined && parenDepth === 0 && bracketDepth === 0) {
        atDeclStart = false;
        if (declStartLine0 < 0) {
          declStartLine0 = line0;
        }
      }
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth > 0) {
        bracketDepth -= 1;
      }
      i += 1;
      continue;
    }

    // Top-level expression-bodied test method arrow (`=>`): require a balanced
    // method parameter list `(...)` before `=>` so C# 11 switch arms never
    // trigger a test method span; clear stale `declHasTestAttr` on non-method `=>`.
    if (
      ch === "=" &&
      text[i + 1] === ">" &&
      exprTestSpan === undefined &&
      openTestSpans.length === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      declHasTestAttr
    ) {
      if (declSawParams) {
        exprTestSpan = {
          startLine0: declStartLine0 >= 0 ? declStartLine0 : line0,
          baseBraceDepth: braceDepth,
        };
      } else {
        declHasTestAttr = false;
      }
      atDeclStart = false;
      i += 2;
      continue;
    }

    if (ch === "{") {
      if (exprTestSpan !== undefined) {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (parenDepth === 0 && bracketDepth === 0) {
        if (openTestSpans.length === 0 && (declHasTestAttr || declHasTestClassAttr)) {
          openTestSpans.push({ startLine0: declStartLine0 >= 0 ? declStartLine0 : line0, depth: braceDepth });
        }
        resetDecl();
      }
      braceDepth += 1;
      i += 1;
      continue;
    }

    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (exprTestSpan !== undefined) {
        if (braceDepth < exprTestSpan.baseBraceDepth) {
          spans.push({ startLine0: exprTestSpan.startLine0, endLine0: line0 });
          exprTestSpan = undefined;
          resetDecl();
        }
        i += 1;
        continue;
      }
      while (openTestSpans.length > 0 && openTestSpans[openTestSpans.length - 1].depth >= braceDepth) {
        const popped = openTestSpans.pop()!;
        spans.push({ startLine0: popped.startLine0, endLine0: line0 });
      }
      if (parenDepth === 0 && bracketDepth === 0) {
        resetDecl();
      }
      i += 1;
      continue;
    }

    if (ch === ";") {
      if (exprTestSpan !== undefined) {
        if (braceDepth === exprTestSpan.baseBraceDepth && parenDepth === 0 && bracketDepth === 0) {
          spans.push({ startLine0: exprTestSpan.startLine0, endLine0: line0 });
          exprTestSpan = undefined;
          resetDecl();
        }
        i += 1;
        continue;
      }
      if (parenDepth === 0 && bracketDepth === 0) {
        if (openTestSpans.length === 0 && declHasTestAttr) {
          spans.push({ startLine0: declStartLine0 >= 0 ? declStartLine0 : line0, endLine0: line0 });
        }
        resetDecl();
      }
      i += 1;
      continue;
    }

    if (exprTestSpan === undefined && parenDepth === 0 && bracketDepth === 0) {
      atDeclStart = false;
      if (declStartLine0 < 0) {
        declStartLine0 = line0;
      }
    }
    i += 1;
  }

  if (exprTestSpan !== undefined) {
    spans.push({ startLine0: exprTestSpan.startLine0, endLine0: lines.length - 1 });
  }
  while (openTestSpans.length > 0) {
    const popped = openTestSpans.pop()!;
    spans.push({ startLine0: popped.startLine0, endLine0: lines.length - 1 });
  }
  return spans;
}

/** The test items inside a file whose path does not make it a test file. Only
 *  Rust and C# mark tests in the source; the others go by path alone. */
export function findTestSpans(languageId: string, filePath: string, lines: readonly string[]): LineSpan0[] {
  if (languageId === "rust") {
    return scanRustTestSpans(lines, true, true);
  }
  return languageId === "csharp" ? findCSharpTestMethodSpans(lines, filePath) : [];
}

export function isInSpans(spans: readonly LineSpan0[], line0: number): boolean {
  return spans.some((span) => line0 >= span.startLine0 && line0 <= span.endLine0);
}

/** Deterministic 5-language test-site classifier for reference lines, sharing
 *  file/directory rules with `isTestFilePath` plus brace-balanced Rust
 *  `#[cfg(test)]`/`#[test]` and C# `[Fact]`/`[Theory]`/`[Test]`/`[TestMethod]`/
 *  `[TestClass]`/`[TestFixture]` spans without 3-line lookback bleed. */
export function isTestReferenceSite(input: {
  languageId: string;
  filePath: string;
  workspaceRoot: string;
  inWorkspace: boolean;
  lines: readonly string[] | undefined;
  line0: number;
  rustCfgTestCache?: Map<string, LineSpan0[]>;
  csharpTestSpanCache?: Map<string, LineSpan0[]>;
}): boolean {
  if (isTestFilePath(input.languageId, input.filePath, input.workspaceRoot, input.inWorkspace)) {
    return true;
  }
  if (input.lines === undefined || (input.languageId !== "rust" && input.languageId !== "csharp")) {
    return false;
  }
  const cache = input.languageId === "rust" ? input.rustCfgTestCache : input.csharpTestSpanCache;
  let spans = cache?.get(input.filePath);
  if (spans === undefined) {
    spans = findTestSpans(input.languageId, input.filePath, input.lines);
    cache?.set(input.filePath, spans);
  }
  return isInSpans(spans, input.line0);
}
