/**
 * The scaffold harvest: a developer sketches a function as comments, `// step 1`,
 * `// step 2`, `// step 3`, and asks fn-gen to write it. Those comments are the
 * spec the human just typed, and the product used to throw them away.
 *
 * Only comments scoped DIRECTLY to the function body are the spec. A comment
 * inside an `if`, a `for` or a closure is commentary on code that already
 * exists, at a different granularity, so depth is the whole predicate.
 *
 * This feeds GENERATION only. `generateTests` must never see a body-scoped
 * comment: `// loop backwards to avoid index shift` is an algorithm note, and a
 * test authored from it couples to the algorithm instead of the behaviour.
 *
 * Pure: no vscode, no clock, no I/O.
 */

import { BracketSyntax } from "./brackets";
import {
  createTsRegexLexState,
  endOfTsWord,
  RUST_CHAR_LIT_RE,
  skipQuotedString,
  skipRustRawString,
  skipTsRegexLiteral,
  skipTsTemplate,
  tsLexOnIdent,
  tsLexOnIncDec,
  tsLexOnPunct,
  tsLexOnValueEnd,
  TsRegexLexState,
} from "./codeLiterals";
import { skipCSharpStringOrChar } from "./csharpLex";
import { commentAt, CommentHit, CommentSyntax, commentSyntaxFor, endOfPlainLiteral } from "./fimComment";
import { TS_LANGUAGE_IDS, TS_TYPE_GROUP_HEAD } from "./tsExtraction";

export interface ScaffoldHarvest {
  /** The comment lines, verbatim and trimmed of leading indentation, in
   *  document order. Empty when nothing was harvested. */
  comments: string[];
  /** Every comment line found in the body, harvested or not. Diagnostic only. */
  considered: number;
}

/**
 * The comments the developer left at the function body's own depth.
 *
 * `bodyText` is the text INSIDE the body: past the opening `{`, or past the
 * Python header's `:`. `bodyTextOfSpan` cuts it off a resolved span. Depth is
 * counted from its first character, so a comment at body depth is one the
 * preceding text leaves no opener unclosed before.
 *
 * `bodyIndent` is Python's predicate and Python's alone. Empty means "derive
 * it", because the resolver only computes it for a docstring target; see
 * `pyBodyIndent`.
 */
export function harvestBodyComments(
  bodyText: string,
  languageId: string,
  bodyIndent: string,
): ScaffoldHarvest {
  const hits = bodyCommentHits(bodyText, languageId, bodyIndent);
  const comments: string[] = [];
  let considered = 0;
  for (const { lines, atBodyDepth } of hits) {
    considered += lines.length;
    if (atBodyDepth) {
      comments.push(...lines);
    }
  }
  return { comments, considered };
}

export interface BodyCommentHit {
  hit: CommentHit;
  /** The comment as harvest renders it, one entry per non-empty line. */
  lines: string[];
  atBodyDepth: boolean;
}

/**
 * Every non-doc comment in `bodyText`, with its rendering and the harvest's
 * depth verdict. `harvestBodyComments` is this filtered to body depth; the
 * sketch keeper needs the offsets too, so it reads the same list rather than
 * re-deriving which comments the harvest would take.
 */
export function bodyCommentHits(bodyText: string, languageId: string, bodyIndent: string): BodyCommentHit[] {
  const syntax = commentSyntaxFor(languageId);
  if (syntax === undefined) {
    return [];
  }
  const pyAtBodyDepth = languageId === "python" ? pyBodyDepthTest(bodyText, bodyIndent, syntax) : undefined;
  const hits: BodyCommentHit[] = [];
  // The openers the text so far leaves unclosed. A closer with no opener of its
  // own is ignored: the function's own `}` ends the text.
  const open: string[] = [];
  walkCode(bodyText, syntax, languageId, {
    comment: (hit) => {
      // A Python docstring is not scaffolding. It is the doc channel already,
      // read as the spec and preserved outside the span, and harvesting it would
      // put the same words on the prompt twice.
      if (hit.kind !== "doc") {
        const atBodyDepth = pyAtBodyDepth !== undefined ? pyAtBodyDepth(hit.index) : open.length === 0;
        hits.push({ hit, lines: commentLines(bodyText, hit, syntax), atBodyDepth });
      }
    },
    code: (start, _end, literal) => {
      const ch = bodyText[start];
      if (literal) {
        return;
      }
      if (CLOSER_OF[ch] !== undefined) {
        open.push(CLOSER_OF[ch]);
      } else if (open.length > 0 && open[open.length - 1] === ch) {
        open.pop();
      }
    },
  });
  return hits;
}

const CLOSER_OF: { readonly [opener: string]: string | undefined } = { "(": ")", "[": "]", "{": "}" };

interface CodeVisitor {
  comment?(hit: CommentHit): void;
  /** One code token: a literal, a TypeScript word or number, or a single
   *  non-blank character. Return true to stop the walk. */
  code(start: number, end: number, literal: boolean): boolean | void;
}

// One forward pass over code: every comment, every literal as one token, every
// other character. Both questions this module asks (where the body opens, how
// deep a comment sits) run on it, so they cannot disagree about a quote.
function walkCode(text: string, syntax: CommentSyntax, languageId: string, visit: CodeVisitor): void {
  const lex = TS_LANGUAGE_IDS.has(languageId) ? createTsRegexLexState() : undefined;
  let i = 0;
  while (i < text.length) {
    if (text[i].trim() === "") {
      if (lex !== undefined && text[i] === "\n") {
        lex.sawNewline = true;
      }
      i++;
      continue;
    }
    // A regex is tested before a comment: the `//` in `/[//]/` is neither.
    const regexEnd = lex !== undefined ? tsRegexEnd(text, i, lex) : -1;
    const hit = regexEnd < 0 ? commentAt(text, syntax, i) : undefined;
    if (hit !== undefined) {
      visit.comment?.(hit);
      if (lex !== undefined && text.slice(hit.index, hit.end).includes("\n")) {
        lex.sawNewline = true;
      }
      i = hit.end;
      continue;
    }
    const literalEnd = regexEnd >= 0 ? regexEnd : endOfCodeLiteral(text, i, syntax, languageId);
    let end = literalEnd;
    if (literalEnd >= 0) {
      if (lex !== undefined) {
        tsLexOnValueEnd(lex);
      }
    } else {
      end = lex !== undefined ? tsTokenEnd(text, i, lex) : i + 1;
    }
    if (visit.code(i, end, literalEnd >= 0) === true) {
      return;
    }
    i = end;
  }
}

// JSX has no regex: `</p>` and `{...props} />` are markup.
function tsRegexEnd(text: string, i: number, lex: TsRegexLexState): number {
  if (text[i] !== "/" || !lex.allowRegex || text[i - 1] === "<") {
    return -1;
  }
  if (text[i + 1] === ">" && text.slice(0, i).trimEnd().endsWith("}")) {
    return -1;
  }
  return skipTsRegexLiteral(text, i);
}

// Consumes one TypeScript word, number or punctuator, and tells the lexer.
function tsTokenEnd(text: string, i: number, lex: TsRegexLexState): number {
  const wordEnd = endOfTsWord(text, i);
  if (wordEnd >= 0) {
    tsLexOnIdent(lex, text.slice(i, wordEnd));
    return wordEnd;
  }
  if (/[0-9]/.test(text[i])) {
    let end = i + 1;
    while (end < text.length && /[0-9A-Za-z_]/.test(text[end])) {
      end++;
    }
    tsLexOnValueEnd(lex);
    return end;
  }
  if ((text[i] === "+" || text[i] === "-") && text[i + 1] === text[i]) {
    tsLexOnIncDec(lex);
    return i + 2;
  }
  tsLexOnPunct(lex, text[i], text[i + 1] ?? "");
  return i + 1;
}

// Offset just past the literal starting at `i`, by the language's own rules, or
// -1 when none starts there.
function endOfCodeLiteral(text: string, i: number, syntax: CommentSyntax, languageId: string): number {
  const ch = text[i];
  if (languageId === "csharp") {
    return skipCSharpStringOrChar(text, i);
  }
  if (languageId === "rust") {
    // `'` is a lifetime tick unless the text has char-literal shape.
    if (ch === "'") {
      const shape = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 12));
      return shape === null ? -1 : i + shape[0].length;
    }
    const rawEnd = skipRustRawString(text, i);
    if (rawEnd >= 0) {
      return rawEnd;
    }
  } else if (languageId === "go" && ch === "`") {
    const close = text.indexOf("`", i + 1);
    return close < 0 ? text.length : close + 1;
  } else if (TS_LANGUAGE_IDS.has(languageId)) {
    if (ch === "`") {
      return skipTsTemplate(text, i);
    }
    if (ch === "'" || ch === '"') {
      // A string ends on its own line. An apostrophe in JSX text is not one.
      const end = Math.min(text.length, skipQuotedString(text, i));
      return text.slice(i, end).replace(/\\\r?\n/g, "").includes("\n") ? i + 1 : end;
    }
  }
  return endOfPlainLiteral(text, syntax, i);
}

/**
 * The body text of a resolved span, ready for `harvestBodyComments`.
 *
 * `spanStartsInBody` is the Python Fork A span: the resolver already moved
 * `span.start` past the preserved docstring, so there is no header left to cut
 * and looking for a `:` would cut at the first annotated local instead.
 *
 * A C# expression-bodied member and a TypeScript concise arrow have no body
 * block: their body is the expression after the `=>`, so sketch comments placed
 * there harvest. Empty when the target has no body at all, such as a bodyless
 * interface signature, which harvests nothing, correctly.
 */
export function bodyTextOfSpan(spanText: string, languageId: string, spanStartsInBody = false): string {
  if (spanStartsInBody) {
    return spanText;
  }
  const syntax = commentSyntaxFor(languageId);
  if (syntax === undefined) {
    return "";
  }
  // Python's body opens at the header's own `:`, the same depth-0 terminator
  // `pySignatureFromSpanText` cuts the signature at. Every other registered
  // language opens at the declaration's `{`; a `{` in a destructured parameter
  // or a generic argument sits at depth > 0 and is skipped for that reason.
  const opener = languageId === "python" ? ":" : "{";
  const at = bodyOpenerAt(spanText, syntax, opener, languageId);
  return at < 0 ? "" : spanText.slice(at + 1);
}

// The first `opener` the text reaches with no bracket left open, skipping
// literals and comments.
//
// Language rules on top:
// - A C# `=>` reached before any body `{` is an expression body. The body is the
//   expression after it, so the index returned is the `>`. A `{` after it (a
//   switch expression, an object initializer) sits inside that expression.
// - A `{` that opens a braced type is depth like any bracket. The code before it
//   says so in most cases (`Promise<{ ok: boolean }>`, Go's `interface{}`). In
//   TypeScript `=> {` is a body in `(a) => {` and a type in
//   `f(): (a) => { b: string } {`, so there the code after the matching `}`
//   decides: only a type is followed by more signature. Rust's braced const
//   generic (`-> Vec<u8, { N }> {`) is told apart the same way. Both tests read code
//   only: `// TODO:` before an Allman brace must not turn the body into a type.
// - A TypeScript span with no body `{` is a concise arrow (`(a) => a + 1;`),
//   whose body starts after the LAST depth-0 `=>`, so a function-type annotation
//   (`const f: (a: number) => number = ...`) is skipped.
function bodyOpenerAt(text: string, syntax: CommentSyntax, opener: string, languageId: string): number {
  const csharp = languageId === "csharp";
  const typescript = TS_LANGUAGE_IDS.has(languageId);
  const typeHead = typescript ? TS_TYPE_GROUP_HEAD : languageId === "go" ? GO_TYPE_GROUP_HEAD : undefined;
  let depth = 0;
  // Just past the last code character so far: not whitespace, not a comment.
  let codeEnd = 0;
  let lastArrow = -1;
  const looksAhead = typescript || languageId === "rust";
  // A `{` that is the body unless what follows its `}` says type.
  let candidate = -1;
  let found = -1;
  walkCode(text, syntax, languageId, {
    code: (start, end, literal) => {
      const previousEnd = codeEnd;
      codeEnd = end;
      if (candidate >= 0 && depth === 0) {
        if (literal || !(typescript ? continuesTsSignature(text, previousEnd, start) : ">,".includes(text[start]))) {
          return true;
        }
        candidate = -1;
      }
      if (literal) {
        return false;
      }
      const ch = text[start];
      if (depth === 0 && ch === "=" && text[start + 1] === ">") {
        if (csharp) {
          found = start + 1;
          return true;
        }
        lastArrow = start + 1;
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        // The longest head is `interface`; slicing keeps the test O(1).
        const head = text.slice(Math.max(0, previousEnd - 10), previousEnd);
        if (ch === opener && depth === 0 && typeHead?.test(head) !== true) {
          if (!looksAhead) {
            found = start;
            return true;
          }
          candidate = start;
        }
        depth++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
      } else if (ch === opener && depth === 0) {
        found = start;
        return true;
      }
      return false;
    },
  });
  if (candidate >= 0) {
    return candidate;
  }
  return found < 0 && typescript ? lastArrow : found;
}

const GO_TYPE_GROUP_HEAD = /\b(?:interface|struct)$/;

// Whether the code at `at`, the first after a `}` ending at `closeEnd`, carries
// on a signature. Nothing here can follow a function body, except that `[` on a
// later line opens the next class member.
function continuesTsSignature(text: string, closeEnd: number, at: number): boolean {
  return "|&={:".includes(text[at]) || (text[at] === "[" && !text.slice(closeEnd, at).includes("\n"));
}

// The comment table already names each language's line openers, block pairs and
// quotes, so the scan's syntax is that row rather than a fourth hand-written
// list. The shortest line opener is the one that always matches first (`///`
// starts with `//`), which is the rule `fimBound` uses too.
export function bracketSyntaxFrom(syntax: CommentSyntax, languageId: string): BracketSyntax {
  let shortestLine = "";
  for (const opener of syntax.line) {
    if (shortestLine === "" || opener.length < shortestLine.length) {
      shortestLine = opener;
    }
  }
  return {
    literalQuotes: syntax.quotes.join(""),
    lineComment: shortestLine,
    // Rust's `'` is a lifetime tick far more often than a char literal, so it is
    // absent from the quote set and only opens a literal where the text has
    // char-literal shape.
    charQuote: languageId === "rust" ? "'" : "",
    blockComment: syntax.block.length > 0 ? [syntax.block[0][0], syntax.block[0][1]] : undefined,
  };
}

// Python has no braces to count, so the body's own indentation IS its depth. The
// compare is exact string equality: a body indented with tabs and a comment
// indented with spaces are not at the same level to any reader, and guessing a
// tab width would harvest from inside an `if`.
function pyBodyDepthTest(
  bodyText: string,
  bodyIndent: string,
  syntax: CommentSyntax,
): (index: number) => boolean {
  const indent = bodyIndent === "" ? pyBodyIndent(bodyText, syntax) : bodyIndent;
  return (index) => {
    const lineStart = bodyText.lastIndexOf("\n", index - 1) + 1;
    return leadingWhitespace(bodyText.slice(lineStart)) === indent;
  };
}

/**
 * Where the body sits, when the resolver did not say.
 *
 * `ResolvedFunction.bodyIndent` is only computed for a docstring target (it is
 * the docstring's own column), so a plain `def` arrives with an empty one and
 * the column has to come off the body itself.
 *
 * The first non-comment statement is the answer: Python's parser puts the body's
 * first statement at the body's column by definition. Comments are the fallback,
 * not the first choice, because the parser lets a `#` sit at ANY column - a
 * hanging comment would otherwise redefine the whole body's depth. When comments
 * are all there is (the pure scaffold, with a `pass` yet to be typed), the
 * shallowest of them is the level the human was writing at.
 */
export function pyBodyIndent(bodyText: string, syntax: CommentSyntax): string {
  let shallowestComment: string | undefined;
  for (const line of bodyText.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const indent = leadingWhitespace(line);
    if (syntax.line.some((opener) => line.trim().startsWith(opener))) {
      if (shallowestComment === undefined || indent.length < shallowestComment.length) {
        shallowestComment = indent;
      }
      continue;
    }
    return indent;
  }
  return shallowestComment ?? "";
}

export function leadingWhitespace(text: string): string {
  return /^[ \t]*/.exec(text)?.[0] ?? "";
}

/**
 * One comment as the prompt lines it becomes: the human's words, with the syntax
 * stripped off.
 *
 * A multi-line block comment is one entry per line - the human wrote it as a
 * list of steps, and one blob would flatten the list they typed. Blank lines and
 * marker-only lines are dropped: an empty entry says nothing and the label above
 * it would be the only content.
 */
function commentLines(bodyText: string, hit: CommentHit, syntax: CommentSyntax): string[] {
  if (hit.kind === "line") {
    const opener = syntax.line.find((o) => bodyText.startsWith(o, hit.index)) ?? "";
    const text = stripDecoration(bodyText.slice(hit.index + opener.length, hit.end), opener);
    return text === "" ? [] : [text];
  }
  const pair = syntax.block.find((p) => bodyText.startsWith(p[0], hit.index));
  if (pair === undefined) {
    return [];
  }
  const end = hit.closed ? hit.end - pair[1].length : hit.end;
  const inner = bodyText.slice(hit.index + pair[0].length, end);
  return inner
    .split("\n")
    // ` * ` continuation stars and a `/**` opener's own star are syntax, not
    // words; `!` covers Rust's `//!` and `/*!` inner-doc forms.
    .map((line) => stripDecoration(line, "*"))
    .filter((line) => line !== "");
}

function stripDecoration(text: string, opener: string): string {
  const decoration = new Set([...opener, "!"]);
  let i = 0;
  while (i < text.length && (decoration.has(text[i]) || text[i] === " " || text[i] === "\t")) {
    i++;
  }
  return text.slice(i).trim();
}
