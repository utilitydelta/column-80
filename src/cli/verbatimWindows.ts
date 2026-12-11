/**
 * Verbatim disk-line window slicer for CLI usage and reference snippets.
 *
 * Unlike `src/core/usageWindows.ts` (which dedents lines for FIM/repair prompt
 * injection), CLI windows preserve exact on-disk leading indentation (`\t` and
 * spaces byte-for-byte) so emitted snippets work directly as exact-whitespace
 * edit anchors without follow-up file reads.
 */
import * as fs from "fs";

export const DEFAULT_USAGE_CONTEXT = 2;
export const MIN_CONTEXT_LINES = 0;
export const MAX_CONTEXT_LINES = 20;
/** Maximum extra lines a verbatim window may auto-extend past `targetLine + linesAfter`
 *  to close an unclosed `(` or `{` opened on the target line. */
export const MAX_MULTILINE_EXTEND = 8;

/** One workspace-filtered reference/usage site. `line` is 0-based. */
export interface VerbatimSite {
  file: string;
  line: number;
}

/** One emitted verbatim disk window with 1-based inclusive line bounds. */
export interface VerbatimWindow {
  file: string;
  /** 1-based inclusive start line on disk. */
  startLine: number;
  /** 1-based inclusive end line on disk. */
  endLine: number;
  /** Exact verbatim disk lines `startLine..endLine`, CRLF normalized to `\n`. */
  text: string;
}

export interface VerbatimWindowOptions {
  /** Context lines above each site (clamped to `>= 0`). */
  linesBefore: number;
  /** Context lines below each site (clamped to `>= 0`). */
  linesAfter: number;
  /** Maximum number of emitted windows (`<= 0` means unlimited). */
  maxWindows: number;
  /** Hard rendered character/byte ceiling across all emitted windows (`<= 0` means unlimited). */
  maxChars: number;
  /** Optional site to exclude (e.g., the declaration line itself). */
  exclude?: VerbatimSite;
  /** Optional per-window header overhead accounted against `maxChars` (default `0`). */
  perWindowChars?: number;
  /** Optional exact per-window header length callback (overrides `perWindowChars` when provided). */
  windowHeaderChars?: (file: string, startLine: number, endLine: number) => number;
  /** When true, measure text lengths in UTF-8 bytes instead of UTF-16 code units. */
  measureBytes?: boolean;
  /** When true, stop admitting further sites once `maxWindows` or `maxChars` is exceeded
   *  so trailing sites never leapfrog a dropped higher-priority site. */
  stopOnBudgetOverflow?: boolean;
  /** Optional callback invoked with the 0-based index of each admitted site in `sites`. */
  onSiteAdmitted?: (siteIndex: number) => void;
  /** Optional injected UTF-8 file reader (default: `fs.readFileSync`). */
  readFileText?: (file: string) => string | undefined;
  /** Optional injected normalized line reader (overrides `readFileText` when supplied). */
  readLines?: (file: string) => readonly string[] | undefined;
}

export interface VerbatimWindowsResult {
  windows: VerbatimWindow[];
  truncated: boolean;
}

/** Split UTF-8 source text into normalized disk lines (BOM stripped, CRLF/CR
 *  normalized to `\n`, single trailing empty element after final newline removed)
 *  while preserving all leading and trailing horizontal whitespace byte-for-byte. */
export function splitNormalizedLines(rawText: string): string[] {
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length === 0) {
    return [];
  }
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function defaultReadFileText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function normalizeInjectedLines(lines: readonly string[]): string[] {
  const out = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out[i] = line.endsWith("\r") ? line.slice(0, -1) : line;
  }
  return out;
}

function sliceMeasuredLength(
  lines: readonly string[],
  start0: number,
  end0: number,
  measureBytes: boolean,
): number {
  let len = Math.max(0, end0 - start0);
  if (measureBytes) {
    for (let i = start0; i <= end0; i++) {
      len += Buffer.byteLength(lines[i], "utf8");
    }
  } else {
    for (let i = start0; i <= end0; i++) {
      len += lines[i].length;
    }
  }
  return len;
}

function totalUsedChars(textChars: number, headerChars: number, windowCount: number): number {
  if (windowCount <= 0) {
    return 0;
  }
  return textChars + headerChars + (windowCount - 1);
}

interface DelimScanState {
  blockCommentDepth: number;
  quote: string | undefined;
  rawRustHashes: number | undefined;
  /** Brace depth stack for active TS/JS template `${...}` interpolations;
   *  when top-of-stack returns to 0 on `}`, scanning resumes inside `` ` ``. */
  templateExprBraceDepths: number[];
  tsLex: TsRegexLexState;
}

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

const VERBATIM_RUST_CHAR_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

function matchRustRawOpen(line: string, i: number): { hashes: number; next: number } | undefined {
  if (i > 0 && /[A-Za-z0-9_]/.test(line[i - 1])) {
    return undefined;
  }
  let j = i;
  if ((line[j] === "b" || line[j] === "c") && line[j + 1] === "r") {
    j += 2;
  } else if (line[j] === "r") {
    j += 1;
  } else {
    return undefined;
  }
  let hashes = 0;
  while (line[j + hashes] === "#") {
    hashes += 1;
  }
  if (line[j + hashes] !== '"') {
    return undefined;
  }
  return { hashes, next: j + hashes + 1 };
}

function scanLineForDelimiters(
  line: string,
  state: DelimScanState,
  opts: { isPython: boolean; isRust: boolean; isGo: boolean; isTsLike: boolean; isCSharp: boolean },
  onOpen: (ch: "(" | "{") => void,
  onClose: (ch: ")" | "}") => void,
): void {
  let i = 0;
  const n = line.length;
  while (i < n) {
    if (state.blockCommentDepth > 0) {
      if (opts.isRust && line[i] === "/" && line[i + 1] === "*") {
        state.blockCommentDepth += 1;
        i += 2;
        continue;
      }
      if (line[i] === "*" && line[i + 1] === "/") {
        state.blockCommentDepth -= 1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (state.rawRustHashes !== undefined) {
      if (line[i] === '"') {
        let h = 0;
        while (h < state.rawRustHashes && line[i + 1 + h] === "#") {
          h += 1;
        }
        if (h === state.rawRustHashes) {
          i += 1 + state.rawRustHashes;
          state.rawRustHashes = undefined;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (state.quote !== undefined) {
      const q = state.quote;
      if (q === '"""' || q === "'''") {
        if (line[i] === "\\" && opts.isPython) {
          i += 2;
          continue;
        }
        if (line.startsWith(q, i)) {
          state.quote = undefined;
          i += 3;
          continue;
        }
        i += 1;
        continue;
      }
      if (q === '@"') {
        if (line[i] === '"') {
          if (line[i + 1] === '"') {
            i += 2;
            continue;
          }
          state.quote = undefined;
          i += 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (q === "`") {
        if (opts.isTsLike && line[i] === "\\") {
          i += 2;
          continue;
        }
        if (opts.isTsLike && line[i] === "$" && line[i + 1] === "{") {
          state.quote = undefined;
          state.templateExprBraceDepths.push(0);
          tsLexOnRegexPrefixPunct(state.tsLex);
          i += 2;
          continue;
        }
        if (line[i] === "`") {
          state.quote = undefined;
          if (opts.isTsLike) {
            tsLexOnValueEnd(state.tsLex);
          }
        }
        i += 1;
        continue;
      }
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === q) {
        state.quote = undefined;
        if (opts.isTsLike) {
          tsLexOnValueEnd(state.tsLex);
        }
      }
      i += 1;
      continue;
    }

    const ch = line[i];
    const next = line[i + 1] ?? "";
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "\r") {
      if (opts.isTsLike) {
        state.tsLex.sawNewline = true;
      }
      i += 1;
      continue;
    }
    if (opts.isPython) {
      if (ch === "#") {
        return;
      }
      if ((ch === '"' && next === '"' && line[i + 2] === '"') || (ch === "'" && next === "'" && line[i + 2] === "'")) {
        state.quote = ch + ch + ch;
        i += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        state.quote = ch;
        i += 1;
        continue;
      }
    } else {
      if (ch === "/" && next === "/") {
        if (opts.isTsLike) {
          state.tsLex.sawNewline = true;
        }
        return;
      }
      if (ch === "/" && next === "*") {
        state.blockCommentDepth = 1;
        i += 2;
        continue;
      }
      if (opts.isTsLike && ch === "/" && state.tsLex.allowRegex) {
        const regexEnd = skipTsRegexLiteral(line, i);
        if (regexEnd > i) {
          tsLexOnValueEnd(state.tsLex);
          i = regexEnd;
          continue;
        }
      }
      if (opts.isRust && (ch === "r" || ch === "b" || ch === "c")) {
        const rawOpen = matchRustRawOpen(line, i);
        if (rawOpen !== undefined) {
          state.rawRustHashes = rawOpen.hashes;
          i = rawOpen.next;
          continue;
        }
      }
      if (opts.isCSharp) {
        if ((ch === "@" && next === '"') || (ch === "$" && next === "@" && line[i + 2] === '"') || (ch === "@" && next === "$" && line[i + 2] === '"')) {
          state.quote = '@"';
          i += ch === "@" && next === '"' ? 2 : 3;
          continue;
        }
        if (ch === '"' && next === '"' && line[i + 2] === '"') {
          state.quote = '"""';
          i += 3;
          continue;
        }
      }
      if ((opts.isTsLike || opts.isGo) && ch === "`") {
        state.quote = "`";
        i += 1;
        continue;
      }
      if (ch === '"') {
        state.quote = '"';
        i += 1;
        continue;
      }
      if (ch === "'") {
        if (opts.isRust) {
          const charMatch = VERBATIM_RUST_CHAR_RE.exec(line.slice(i, i + 16));
          if (charMatch !== null) {
            i += charMatch[0].length;
            continue;
          }
          // Rust lifetime / label tick (`'a`, `'static`): not a quoted literal.
          i += 1;
          continue;
        }
        state.quote = "'";
        i += 1;
        continue;
      }
    }

    if (opts.isTsLike) {
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_$]/.test(line[j])) {
          j += 1;
        }
        const word = line.slice(i, j);
        tsLexOnIdent(state.tsLex, word);
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[0-9A-Za-z_]/.test(line[j])) {
          j += 1;
        }
        tsLexOnValueEnd(state.tsLex);
        i = j;
        continue;
      }
      if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
        tsLexOnIncDec(state.tsLex);
        i += 2;
        continue;
      }
    }

    if (ch === "(" || ch === "{") {
      if (ch === "{" && opts.isTsLike && state.templateExprBraceDepths.length > 0) {
        state.templateExprBraceDepths[state.templateExprBraceDepths.length - 1] += 1;
      }
      onOpen(ch);
      if (opts.isTsLike) {
        if (ch === "(") {
          tsLexOnOpenParen(state.tsLex);
        } else {
          tsLexOnRegexPrefixPunct(state.tsLex);
        }
      }
    } else if (ch === ")" || ch === "}") {
      if (ch === "}" && opts.isTsLike && state.templateExprBraceDepths.length > 0) {
        const topIdx = state.templateExprBraceDepths.length - 1;
        if (state.templateExprBraceDepths[topIdx] > 0) {
          state.templateExprBraceDepths[topIdx] -= 1;
          onClose("}");
          tsLexOnRegexPrefixPunct(state.tsLex);
        } else {
          state.templateExprBraceDepths.pop();
          state.quote = "`";
          tsLexOnValueEnd(state.tsLex);
        }
      } else {
        onClose(ch);
        if (opts.isTsLike) {
          if (ch === ")") {
            tsLexOnCloseParen(state.tsLex);
          } else {
            tsLexOnRegexPrefixPunct(state.tsLex);
          }
        }
      }
    } else if (opts.isTsLike) {
      tsLexOnPunct(state.tsLex, ch, next);
    }
    i += 1;
  }
  if (opts.isTsLike) {
    state.tsLex.sawNewline = true;
  }
  // Single-line quotes (`"`, `'`) never legally span lines in TS/JS/Go/C#/Python;
  // Rust normal double-quoted strings CAN span multiple lines, so preserve `"` in Rust.
  if (state.quote === "'" || (state.quote === '"' && !opts.isRust)) {
    state.quote = undefined;
  }
}

/** Extend `baseEnd0` when `lines[targetLine0]` opens an unclosed `(` or `{`
 *  (multi-line call, match/block, struct/object literal) until its net balance
 *  returns to 0, capped at `baseEnd0 + MAX_MULTILINE_EXTEND` and EOF. Single-line
 *  statements balanced on `targetLine0` return `baseEnd0` unchanged. */
export function computeMultilineExtendedEnd0(
  lines: readonly string[],
  targetLine0: number,
  baseEnd0: number,
  file = "",
): number {
  if (targetLine0 < 0 || targetLine0 >= lines.length) {
    return baseEnd0;
  }
  const opts = {
    isPython: /\.pyi?$/i.test(file),
    isRust: /\.rs$/i.test(file),
    isGo: /\.go$/i.test(file),
    isTsLike: /\.[cm]?[jt]sx?$/i.test(file),
    isCSharp: /\.cs$/i.test(file),
  };
  const state: DelimScanState = {
    blockCommentDepth: 0,
    quote: undefined,
    rawRustHashes: undefined,
    templateExprBraceDepths: [],
    tsLex: createTsRegexLexState(),
  };
  let parenOpen = 0;
  let braceOpen = 0;
  scanLineForDelimiters(
    lines[targetLine0],
    state,
    opts,
    (ch) => {
      if (ch === "(") parenOpen += 1;
      else braceOpen += 1;
    },
    (ch) => {
      if (ch === ")" && parenOpen > 0) parenOpen -= 1;
      else if (ch === "}" && braceOpen > 0) braceOpen -= 1;
    },
  );
  if (parenOpen === 0 && braceOpen === 0) {
    return baseEnd0;
  }

  const trackParen = parenOpen > 0;
  const trackBrace = braceOpen > 0;
  const maxEnd0 = Math.min(lines.length - 1, baseEnd0 + MAX_MULTILINE_EXTEND);
  for (let lineIdx = targetLine0 + 1; lineIdx <= maxEnd0; lineIdx++) {
    scanLineForDelimiters(
      lines[lineIdx],
      state,
      opts,
      (ch) => {
        if (ch === "(" && trackParen) parenOpen += 1;
        else if (ch === "{" && trackBrace) braceOpen += 1;
      },
      (ch) => {
        if (ch === ")" && trackParen && parenOpen > 0) parenOpen -= 1;
        else if (ch === "}" && trackBrace && braceOpen > 0) braceOpen -= 1;
      },
    );
    if ((!trackParen || parenOpen === 0) && (!trackBrace || braceOpen === 0)) {
      return Math.max(baseEnd0, lineIdx);
    }
  }
  return Math.max(baseEnd0, maxEnd0);
}

interface PendingInterval {
  file: string;
  start0: number;
  end0: number;
  minTarget0: number;
  maxTarget0: number;
  firstOrder: number;
  charLen: number;
  headerLen: number;
}

/**
 * Slice exact verbatim disk-indented windows around `sites`, coalescing
 * overlapping or adjacent windows in the same file while preserving caller
 * priority order and dropping whole windows whenever `maxWindows` or `maxChars`
 * would be exceeded.
 */
export function collectVerbatimWindows(
  sites: readonly VerbatimSite[],
  options: VerbatimWindowOptions,
): VerbatimWindowsResult {
  if (sites.length === 0) {
    return { windows: [], truncated: false };
  }

  const linesBefore = Number.isFinite(options.linesBefore) ? Math.max(0, Math.floor(options.linesBefore)) : 0;
  const linesAfter = Number.isFinite(options.linesAfter) ? Math.max(0, Math.floor(options.linesAfter)) : 0;
  const maxWindows = Number.isFinite(options.maxWindows) ? Math.floor(options.maxWindows) : 0;
  const maxChars = Number.isFinite(options.maxChars) ? Math.floor(options.maxChars) : 0;
  const perWindowChars =
    options.perWindowChars !== undefined && Number.isFinite(options.perWindowChars)
      ? Math.max(0, Math.floor(options.perWindowChars))
      : 0;
  const measureHeader = (file: string, start0: number, end0: number): number => {
    if (options.windowHeaderChars === undefined) {
      return perWindowChars;
    }
    const raw = options.windowHeaderChars(file, start0 + 1, end0 + 1);
    return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
  };
  const measureBytes = options.measureBytes === true;
  const stopOnBudgetOverflow = options.stopOnBudgetOverflow === true;
  const onSiteAdmitted = options.onSiteAdmitted;
  const exclude = options.exclude;
  const readFileText = options.readFileText ?? defaultReadFileText;

  const lineCache = new Map<string, readonly string[] | undefined>();
  const getLines = (file: string): readonly string[] | undefined => {
    if (lineCache.has(file)) {
      return lineCache.get(file);
    }
    let lines: readonly string[] | undefined;
    if (options.readLines !== undefined) {
      const provided = options.readLines(file);
      lines = provided !== undefined ? normalizeInjectedLines(provided) : undefined;
    } else {
      const raw = readFileText(file);
      lines = raw !== undefined ? splitNormalizedLines(raw) : undefined;
    }
    lineCache.set(file, lines);
    return lines;
  };

  // Single global priority-order pass: each site is coalesced into already-
  // accepted same-file intervals or admitted standalone only if global
  // `maxWindows` and `maxChars` stay within bounds, so lower-priority sites
  // can never inflate or evict higher-priority sites in any file.
  const acceptedByFile = new Map<string, PendingInterval[]>();
  let windowCount = 0;
  let totalTextChars = 0;
  let totalHeaderChars = 0;
  let truncated = false;

  for (let order = 0; order < sites.length; order++) {
    const site = sites[order];
    if (!Number.isInteger(site.line) || site.line < 0) {
      continue;
    }
    if (exclude !== undefined && site.file === exclude.file && site.line === exclude.line) {
      continue;
    }
    const lines = getLines(site.file);
    if (lines === undefined || site.line >= lines.length) {
      continue;
    }

    let start0 = Math.max(0, site.line - linesBefore);
    const baseEnd0 = Math.min(lines.length - 1, site.line + linesAfter);
    let end0 = computeMultilineExtendedEnd0(lines, site.line, baseEnd0, site.file);

    // Trim leading/trailing blank lines strictly outside the target line so
    // blank separator lines do not glue unrelated sites together while always
    // keeping the target line itself and any internal blank lines.
    while (start0 < site.line && lines[start0].trim() === "") {
      start0 += 1;
    }
    while (end0 > site.line && lines[end0].trim() === "") {
      end0 -= 1;
    }

    let accepted = acceptedByFile.get(site.file);
    let minStart0 = start0;
    let maxEnd0 = end0;
    let minTarget0 = site.line;
    let maxTarget0 = site.line;
    let firstOrder = order;
    let overlapCount = 0;
    let oldLenSum = 0;
    let oldHeaderSum = 0;

    if (accepted !== undefined) {
      for (const iv of accepted) {
        if (iv.start0 <= end0 + 1 && start0 <= iv.end0 + 1) {
          overlapCount += 1;
          oldLenSum += iv.charLen;
          oldHeaderSum += iv.headerLen;
          if (iv.start0 < minStart0) minStart0 = iv.start0;
          if (iv.end0 > maxEnd0) maxEnd0 = iv.end0;
          if (iv.minTarget0 < minTarget0) minTarget0 = iv.minTarget0;
          if (iv.maxTarget0 > maxTarget0) maxTarget0 = iv.maxTarget0;
          if (iv.firstOrder < firstOrder) firstOrder = iv.firstOrder;
        }
      }
    }

    if (overlapCount === 0) {
      const candLen = sliceMeasuredLength(lines, start0, end0, measureBytes);
      const candHeader = measureHeader(site.file, start0, end0);
      const newWinCount = windowCount + 1;
      const newTextChars = totalTextChars + candLen;
      const newHeaderChars = totalHeaderChars + candHeader;
      if (
        (maxWindows > 0 && newWinCount > maxWindows) ||
        (maxChars > 0 && totalUsedChars(newTextChars, newHeaderChars, newWinCount) > maxChars)
      ) {
        truncated = true;
        if (stopOnBudgetOverflow) {
          break;
        }
        continue;
      }
      if (accepted === undefined) {
        accepted = [];
        acceptedByFile.set(site.file, accepted);
      }
      accepted.push({
        file: site.file,
        start0,
        end0,
        minTarget0: site.line,
        maxTarget0: site.line,
        firstOrder: order,
        charLen: candLen,
        headerLen: candHeader,
      });
      windowCount = newWinCount;
      totalTextChars = newTextChars;
      totalHeaderChars = newHeaderChars;
      onSiteAdmitted?.(order);
      continue;
    }

    while (minStart0 < minTarget0 && lines[minStart0].trim() === "") {
      minStart0 += 1;
    }
    while (maxEnd0 > maxTarget0 && lines[maxEnd0].trim() === "") {
      maxEnd0 -= 1;
    }

    const mergedLen = sliceMeasuredLength(lines, minStart0, maxEnd0, measureBytes);
    const mergedHeader = measureHeader(site.file, minStart0, maxEnd0);
    const newWinCount = windowCount - overlapCount + 1;
    const newTextChars = totalTextChars - oldLenSum + mergedLen;
    const newHeaderChars = totalHeaderChars - oldHeaderSum + mergedHeader;
    if (maxChars > 0 && totalUsedChars(newTextChars, newHeaderChars, newWinCount) > maxChars) {
      truncated = true;
      if (stopOnBudgetOverflow) {
        break;
      }
      continue;
    }

    const merged: PendingInterval = {
      file: site.file,
      start0: minStart0,
      end0: maxEnd0,
      minTarget0,
      maxTarget0,
      firstOrder,
      charLen: mergedLen,
      headerLen: mergedHeader,
    };
    const nextAccepted: PendingInterval[] = [];
    let inserted = false;
    for (const iv of accepted!) {
      if (iv.start0 <= end0 + 1 && start0 <= iv.end0 + 1) {
        if (!inserted) {
          nextAccepted.push(merged);
          inserted = true;
        }
      } else {
        nextAccepted.push(iv);
      }
    }
    acceptedByFile.set(site.file, nextAccepted);
    windowCount = newWinCount;
    totalTextChars = newTextChars;
    totalHeaderChars = newHeaderChars;
    onSiteAdmitted?.(order);
  }

  const emitted: PendingInterval[] = [];
  for (const list of acceptedByFile.values()) {
    for (const iv of list) {
      emitted.push(iv);
    }
  }
  emitted.sort((a, b) => a.firstOrder - b.firstOrder || a.file.localeCompare(b.file) || a.start0 - b.start0);

  const windows: VerbatimWindow[] = [];
  for (const item of emitted) {
    const lines = getLines(item.file);
    if (lines === undefined || item.start0 < 0 || item.end0 >= lines.length) {
      continue;
    }
    windows.push({
      file: item.file,
      startLine: item.start0 + 1,
      endLine: item.end0 + 1,
      text: lines.slice(item.start0, item.end0 + 1).join("\n"),
    });
  }

  return { windows, truncated };
}
