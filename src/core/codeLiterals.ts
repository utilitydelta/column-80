/**
 * Literal lexing the core scanners and the CLI share: TypeScript regex and
 * template literals, Rust raw strings. A quote or bracket inside one of these
 * is text, and a scan that reads it as structure loses count for the rest of
 * the function.
 *
 * Pure: no vscode, no clock, no I/O.
 */

/** TS/JS keywords after which `/` begins a regular expression literal rather than division. */
export const TS_REGEX_PREFIX_KEYWORDS: ReadonlySet<string> = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "do",
  "else",
  "yield",
  "await",
  "new",
  "instanceof",
  "export",
  "default",
]);

/** TS/JS control-flow keywords whose parenthesized header can be immediately
 *  followed by a statement starting with a regular expression literal. */
export const TS_CONTROL_PAREN_KEYWORDS: ReadonlySet<string> = new Set([
  "if",
  "while",
  "for",
  "with",
]);

export type TsPendingControlHeader = "none" | "for" | "ctrl";

export interface TsRegexLexState {
  /** True when the next `/` in TS/JS code begins a regex literal rather than division. */
  allowRegex: boolean;
  /** True when the immediately preceding non-trivia TS/JS token was `.`. */
  prevWasDot: boolean;
  /** True when a line terminator occurred since the last non-trivia token
   *  (disambiguates TS postfix non-null `x! / 2` from prefix `x\n!/re/`). */
  sawNewline: boolean;
  /** Tracks `if`/`while`/`for`/`for await`/`with` before their header `(`. */
  pendingControlHeader: TsPendingControlHeader;
  /** Stack of booleans per active `(`: true if its matching `)` closes a control header. */
  parenControlStack: boolean[];
}

export function createTsRegexLexState(): TsRegexLexState {
  return {
    allowRegex: true,
    prevWasDot: false,
    sawNewline: false,
    pendingControlHeader: "none",
    parenControlStack: [],
  };
}

export function tsLexOnValueEnd(state: TsRegexLexState): void {
  state.allowRegex = false;
  state.prevWasDot = false;
  state.sawNewline = false;
  state.pendingControlHeader = "none";
}

export function tsLexOnRegexPrefixPunct(state: TsRegexLexState): void {
  state.allowRegex = true;
  state.prevWasDot = false;
  state.sawNewline = false;
  state.pendingControlHeader = "none";
}

export function tsLexOnIdent(state: TsRegexLexState, word: string): void {
  const notDot = !state.prevWasDot;
  if (notDot && word === "for") {
    state.pendingControlHeader = "for";
  } else if (notDot && state.pendingControlHeader === "for" && word === "await") {
    state.pendingControlHeader = "ctrl";
  } else if (notDot && TS_CONTROL_PAREN_KEYWORDS.has(word)) {
    state.pendingControlHeader = "ctrl";
  } else {
    state.pendingControlHeader = "none";
  }
  state.allowRegex = notDot && TS_REGEX_PREFIX_KEYWORDS.has(word);
  state.prevWasDot = false;
  state.sawNewline = false;
}

export function tsLexOnIncDec(state: TsRegexLexState): void {
  state.prevWasDot = false;
  state.sawNewline = false;
  state.pendingControlHeader = "none";
}

export function tsLexOnOpenParen(state: TsRegexLexState): void {
  state.parenControlStack.push(state.pendingControlHeader !== "none");
  state.pendingControlHeader = "none";
  state.allowRegex = true;
  state.prevWasDot = false;
  state.sawNewline = false;
}

export function tsLexOnCloseParen(state: TsRegexLexState): void {
  state.allowRegex = state.parenControlStack.pop() === true;
  state.pendingControlHeader = "none";
  state.prevWasDot = false;
  state.sawNewline = false;
}

export function tsLexOnPunct(state: TsRegexLexState, ch: string, next: string): void {
  if (ch === "(") {
    tsLexOnOpenParen(state);
    return;
  }
  if (ch === ")") {
    tsLexOnCloseParen(state);
    return;
  }
  if (ch === ".") {
    state.allowRegex = false;
    state.prevWasDot = true;
    state.sawNewline = false;
    state.pendingControlHeader = "none";
    return;
  }
  if (ch === "]") {
    tsLexOnValueEnd(state);
    return;
  }
  if (ch === "!" && next !== "=") {
    state.allowRegex = state.allowRegex || state.sawNewline;
    state.prevWasDot = false;
    state.sawNewline = false;
    state.pendingControlHeader = "none";
    return;
  }
  tsLexOnRegexPrefixPunct(state);
}

/** Skip a TS/JS regular expression literal starting at `text[slashIdx] === "/"`,
 *  handling `\.` escapes, `[...]` character classes (where `/` does not terminate),
 *  and trailing flag letters. Returns the index immediately after the literal and
 *  flags, or `-1` on comment starts (`//`, `/*`), unescaped newlines, or EOF. */
export function skipTsRegexLiteral(text: string, slashIdx: number): number {
  if (text[slashIdx] !== "/") {
    return -1;
  }
  const first = text[slashIdx + 1];
  if (first === undefined || first === "/" || first === "*" || first === "\n" || first === "\r") {
    return -1;
  }
  let i = slashIdx + 1;
  let inCharClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") {
      return -1;
    }
    if (ch === "\\") {
      const escaped = text[i + 1];
      if (escaped === undefined || escaped === "\n" || escaped === "\r") {
        return -1;
      }
      i += 2;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      i += 1;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (ch === "/") {
      let end = i + 1;
      while (end < text.length && /[A-Za-z]/.test(text[end])) {
        end += 1;
      }
      return end;
    }
    i += 1;
  }
  return -1;
}

/** Index of the last character of the block comment opening at `openIdx`. */
export function skipBlockComment(text: string, openIdx: number, nested: boolean): number {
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

/** Index just past the Rust raw string opening at `start`, or -1 when none does. */
export function skipRustRawString(text: string, start: number): number {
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

/** Index just past the backslash-escaped literal whose quote sits at `start`. */
export function skipQuotedString(text: string, start: number): number {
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

export function hasLineBreakBetween(text: string, start: number, end: number): boolean {
  const nl = text.indexOf("\n", start);
  if (nl >= 0 && nl < end) {
    return true;
  }
  const cr = text.indexOf("\r", start);
  return cr >= 0 && cr < end;
}

/** Index just past the template literal opening at `start`, `${...}` holes included. */
export function skipTsTemplate(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      return i + 1;
    }
    if (ch === "$" && text[i + 1] === "{") {
      i += 2;
      let depth = 1;
      const lex = createTsRegexLexState();
      while (i < text.length && depth > 0) {
        const inner = text[i];
        if (inner === " " || inner === "\t" || inner === "\n" || inner === "\r" || inner === "\f" || inner === "\v") {
          if (inner === "\n" || inner === "\r") {
            lex.sawNewline = true;
          }
          i += 1;
          continue;
        }
        if (inner === "/" && text[i + 1] === "/") {
          const nl = text.indexOf("\n", i + 2);
          i = nl < 0 ? text.length : nl + 1;
          lex.sawNewline = true;
          continue;
        }
        if (inner === "/" && text[i + 1] === "*") {
          const end = skipBlockComment(text, i, false) + 1;
          if (hasLineBreakBetween(text, i, end)) {
            lex.sawNewline = true;
          }
          i = end;
          continue;
        }
        if (inner === "/" && lex.allowRegex) {
          const regexEnd = skipTsRegexLiteral(text, i);
          if (regexEnd > i) {
            tsLexOnValueEnd(lex);
            i = regexEnd;
            continue;
          }
        }
        if (inner === '"' || inner === "'") {
          i = skipQuotedString(text, i);
          tsLexOnValueEnd(lex);
          continue;
        }
        if (inner === "`") {
          i = skipTsTemplate(text, i);
          tsLexOnValueEnd(lex);
          continue;
        }
        if (inner === "{") {
          depth += 1;
          tsLexOnRegexPrefixPunct(lex);
          i += 1;
          continue;
        }
        if (inner === "}") {
          depth -= 1;
          tsLexOnRegexPrefixPunct(lex);
          i += 1;
          continue;
        }
        const wordEnd = endOfTsWord(text, i);
        if (wordEnd >= 0) {
          tsLexOnIdent(lex, text.slice(i, wordEnd));
          i = wordEnd;
          continue;
        }
        if (/[0-9]/.test(inner)) {
          let j = i + 1;
          while (j < text.length && /[0-9A-Za-z_]/.test(text[j])) {
            j += 1;
          }
          tsLexOnValueEnd(lex);
          i = j;
          continue;
        }
        if ((inner === "+" && text[i + 1] === "+") || (inner === "-" && text[i + 1] === "-")) {
          tsLexOnIncDec(lex);
          i += 2;
          continue;
        }
        tsLexOnPunct(lex, inner, text[i + 1] ?? "");
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return text.length;
}

/** Offset just past the TypeScript identifier at `pos`, or -1. Any script: a
 *  `σ` read as punctuation makes the division after it look like a regex. */
export function endOfTsWord(text: string, pos: number): number {
  TS_WORD_RE.lastIndex = pos;
  return TS_WORD_RE.test(text) ? TS_WORD_RE.lastIndex : -1;
}

const TS_WORD_RE = /[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/uy;

/** A Rust char literal, as opposed to a lifetime tick. At most 12 characters. */
export const RUST_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

/** The identifier starting at `pos`, or undefined when none does. */
export function readWord(text: string, pos: number, allowDollar: boolean): { word: string; end: number } | undefined {
  const ch = text[pos];
  if (ch === undefined) {
    return undefined;
  }
  const startRe = allowDollar ? /[A-Za-z_$]/ : /[A-Za-z_]/;
  if (!startRe.test(ch)) {
    return undefined;
  }
  const partRe = allowDollar ? /[A-Za-z0-9_$]/ : /[A-Za-z0-9_]/;
  let end = pos + 1;
  while (end < text.length && partRe.test(text[end])) {
    end += 1;
  }
  return { word: text.slice(pos, end), end };
}
