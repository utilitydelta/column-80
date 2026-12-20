/**
 * Pure leading-trivia scanner for CLI line addressing (`c80 body`, `c80 refs`,
 * `c80 callers`, `c80 pack`). Kept free of `src/cli/*` imports so
 * `addressing.ts` and `bodyCore.ts` share identical rules with zero cycles.
 */
import { attachRunStart } from "../core/symbols";

const MAX_LEADING_TRIVIA_FALLBACK_SCAN_LINES = 200;
const RUST_CHAR_LITERAL_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;
const CSHARP_TRIVIA_DIRECTIVE_RE = /^#(?:pragma|nullable|region|endregion)\b/;
const CSHARP_MODIFIER_WORDS =
  "(?:public|private|protected|internal|static|async|virtual|override|abstract|sealed|extern|unsafe|new|partial|readonly|volatile|required|ref|file|fixed)";
const CSHARP_MODIFIER_ONLY_LINE_RE = new RegExp(
  `^${CSHARP_MODIFIER_WORDS}(?:\\s+${CSHARP_MODIFIER_WORDS})*$`,
);
// Matches a C# member head split before the member name (`public void`,
// `public static async Task<Foo>`, `public (int, string)`), excluding type/
// namespace headers and method-signature lines that already have `Name(`.
const CSHARP_MODIFIER_RETURN_TYPE_RE = new RegExp(
  `^(${CSHARP_MODIFIER_WORDS}(?:\\s+${CSHARP_MODIFIER_WORDS})*)\\s+((?!(?:class|struct|interface|enum|record|delegate|namespace|event)\\b)(?:\\([^;{}=]+\\)|[A-Za-z_@][\\w@.<>,\\[\\]?\\s()]*))$`,
);

function isCSharpDeclHeadContinuationLine(rawSlice: string): boolean {
  const code = rawSlice.replace(/\/\/.*$/, "").trim();
  if (code.length === 0 || /[;{}=]/.test(code)) {
    return false;
  }
  if (CSHARP_MODIFIER_ONLY_LINE_RE.test(code)) {
    return true;
  }
  const m = CSHARP_MODIFIER_RETURN_TYPE_RE.exec(code);
  return m !== null && !/[A-Za-z0-9_@]\s*\(/.test(m[2]);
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

function isTsLikeTriviaLanguage(languageId: string): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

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
  const isTsLike = isTsLikeTriviaLanguage(languageId);
  const isDecoratorLang = isPython || isTsLike;

  let blockCommentDepth = 0;
  let attrKind: "bracket" | "decorator" | "angle" | null = null;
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
  // In Python, a top-level comment or decorator before a declaration cannot be
  // indented past the declaration head; lines indented deeper belong to a prior block.
  const pyHeadIndent =
    isPython && head0 < lines.length ? leadingIndentWidth(lines[head0] ?? "") : Number.POSITIVE_INFINITY;

  for (let idx = start0; idx < head0; idx++) {
    const line = lines[idx] ?? "";
    if (blockCommentDepth === 0 && attrKind === null && line.trim() === "") {
      return idx;
    }
    if (
      isPython &&
      blockCommentDepth === 0 &&
      attrKind === null &&
      leadingIndentWidth(line) > pyHeadIndent
    ) {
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
        } else if (attrKind === "angle") {
          if (ch === "=" && line[i + 1] === ">") {
            i += 2;
            continue;
          }
          if (ch === "<") {
            attrDepth += 1;
          } else if (ch === ">") {
            attrDepth -= 1;
            if (attrDepth <= 0 && templateExprBraceDepths.length === 0) {
              attrKind = null;
              attrDepth = 0;
              afterDecoratorChain = true;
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
      if (isCSharp && ch === "#") {
        if (CSHARP_TRIVIA_DIRECTIVE_RE.test(line.slice(i))) {
          break;
        }
        return idx;
      }
      if (isCSharp && ch === "[") {
        attrKind = "bracket";
        attrDepth = 1;
        i += 1;
        continue;
      }
      if (isCSharp && !afterDecoratorChain && isCSharpDeclHeadContinuationLine(line.slice(i))) {
        break;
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
          attrKind = "angle";
          attrDepth = 1;
          tsRegexState.canStartRegex = true;
          tsRegexState.afterDot = false;
          afterDecoratorChain = false;
          i += 1;
          continue;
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
      } else if (attrKind === "angle") {
        if (ch === "=" && headLine[i + 1] === ">") {
          i += 2;
          continue;
        }
        if (ch === "<") {
          attrDepth += 1;
        } else if (ch === ">") {
          attrDepth -= 1;
          if (attrDepth <= 0 && templateExprBraceDepths.length === 0) {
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
    const badLine = scanLeadingTrivia(lines, start, head0, languageId, allowAttributeCloseOnHead);
    if (badLine === head0) {
      return start;
    }
    start = badLine + 1;
  }
  return head0;
}

/** Return the earliest 0-based line of attached leading trivia (docs, comments,
 *  attributes/decorators, C# preprocessor directives/modifier lines) for the
 *  declaration heading at `head0`. Runs `attachRunStart` first, then falls back
 *  to a bounded upward `findStrictLeadingTriviaStart` scan when a multi-line
 *  block comment, attribute, or decorator spans an internal blank line or
 *  closes at column 0 on `head0`. */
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
  const isPython = languageId === "python";
  const headIndent = leadingIndentWidth(lines[head0] ?? "");
  const prevLine = start0 > 0 ? (lines[start0 - 1] ?? "") : "";
  const needsFallback =
    start0 === head0 ||
    (start0 > 0 &&
      (prevLine.trim() === "" ||
        (!isPython && leadingIndentWidth(prevLine) > headIndent) ||
        /(?:[\])]|\*\/)/.test(prevLine) ||
        (isPython && (prevLine.includes('"""') || prevLine.includes("'''"))) ||
        (languageId === "csharp" &&
          (CSHARP_TRIVIA_DIRECTIVE_RE.test(prevLine.trim()) ||
            isCSharpDeclHeadContinuationLine(prevLine)))));
  if (needsFallback) {
    const fallbackStart0 = findStrictLeadingTriviaStart(
      lines,
      Math.max(0, head0 - MAX_LEADING_TRIVIA_FALLBACK_SCAN_LINES),
      head0,
      languageId,
      allowAttrCloseOnHead,
    );
    if (fallbackStart0 < start0) {
      return fallbackStart0;
    }
  }
  return start0;
}

/** Return the index of the declaration whose attached leading trivia strictly
 *  covers `targetLine0` (`triviaStart0 <= targetLine0 < defLine0`), preferring
 *  the nearest declaration below `targetLine0`. Returns `-1` when none matches. */
export function findAttachedTriviaTargetIndex(
  defLines0: readonly number[],
  targetLine0: number,
  lines: readonly string[],
  languageId?: string,
): number {
  const lang = languageId ?? "";
  let bestIdx = -1;
  let bestDefLine0 = Number.POSITIVE_INFINITY;
  for (let i = 0; i < defLines0.length; i++) {
    const defLine0 = defLines0[i];
    if (defLine0 <= targetLine0 || defLine0 >= bestDefLine0 || defLine0 >= lines.length) {
      continue;
    }
    const triviaStart0 = findAttachedLeadingTriviaStart(lines, defLine0, lang, lang !== "python");
    if (triviaStart0 <= targetLine0) {
      bestIdx = i;
      bestDefLine0 = defLine0;
    }
  }
  return bestIdx;
}

/** True when `line` is empty/whitespace or a standalone comment / C# trivia
 *  preprocessor line (never real code). */
export function isBlankOrCommentGapLine(line: string | undefined, languageId?: string): boolean {
  const trimmed = (line ?? "").trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (languageId === "python") {
    return trimmed.startsWith("#");
  }
  const isBlockCommentInterior =
    trimmed === "*" ||
    trimmed.startsWith("*/") ||
    trimmed.startsWith("* ") ||
    trimmed.startsWith("*\t");
  if (trimmed.startsWith("//") || trimmed.startsWith("/*") || isBlockCommentInterior || trimmed.endsWith("*/")) {
    return true;
  }
  if (languageId === "csharp" && CSHARP_TRIVIA_DIRECTIVE_RE.test(trimmed)) {
    return true;
  }
  return false;
}

/** When `targetLine0` sits on a blank line or comment-only gap line, scan
 *  strictly forward across blank lines and comments/attributes/decorators to
 *  the next declaration index in `defLines0` below `targetLine0`. Returns `-1`
 *  when `targetLine0` is real code, no symbol follows before EOF, or a real
 *  code line intervenes before the next symbol. */
export function findNextGapSymbolIndex(
  defLines0: readonly number[],
  targetLine0: number,
  lines: readonly string[],
  languageId?: string,
): number {
  if (targetLine0 < 0 || targetLine0 >= lines.length) {
    return -1;
  }
  const lang = languageId ?? "";
  if (!isBlankOrCommentGapLine(lines[targetLine0], lang)) {
    return -1;
  }
  const isPython = lang === "python";
  const isRust = lang === "rust";
  const isCSharp = lang === "csharp";
  let blockDepth = 0;

  for (let idx = targetLine0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const trimmed = line.trim();

    if (blockDepth > 0) {
      let i = 0;
      while (i < line.length && blockDepth > 0) {
        if (isRust && line[i] === "/" && line[i + 1] === "*") {
          blockDepth += 1;
          i += 2;
        } else if (line[i] === "*" && line[i + 1] === "/") {
          blockDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }

    if (trimmed.length === 0) {
      continue;
    }

    // Check direct declaration or attached trivia match at the first non-blank line reached.
    let exactIdx = -1;
    for (let i = 0; i < defLines0.length; i++) {
      if (defLines0[i] === idx) {
        exactIdx = i;
        break;
      }
    }
    if (exactIdx >= 0) {
      return exactIdx;
    }
    const triviaIdx = findAttachedTriviaTargetIndex(defLines0, idx, lines, lang);
    if (triviaIdx >= 0) {
      return triviaIdx;
    }

    if (isPython && trimmed.startsWith("#")) {
      continue;
    }
    if (!isPython && trimmed.startsWith("//")) {
      continue;
    }
    if (isCSharp && CSHARP_TRIVIA_DIRECTIVE_RE.test(trimmed)) {
      continue;
    }
    if (!isPython && trimmed.startsWith("/*")) {
      blockDepth = 1;
      let i = line.indexOf("/*") + 2;
      while (i < line.length && blockDepth > 0) {
        if (isRust && line[i] === "/" && line[i + 1] === "*") {
          blockDepth += 1;
          i += 2;
        } else if (line[i] === "*" && line[i + 1] === "/") {
          blockDepth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    // Hit real non-comment code without matching a symbol declaration.
    return -1;
  }

  return -1;
}
