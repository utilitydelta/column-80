/**
 * The span's types-in-play, for a repair round.
 *
 * The defect this closes, from two live captures: the repair surface followed
 * the DIAGNOSTIC's one named type per round, so a span whose fix needs two
 * types never saw both, and a diagnostic class the classifier did not know
 * injected nothing at all. Disclosure follows the question, not the
 * diagnostic: what the model is asked to repair is the SPAN, so the span is
 * what names the types.
 *
 * Pure, offline, never throws. The per-language signature legs are the ones the
 * FIM whole-block detector already uses (fimWholeBlock.ts); what is new here is
 * the BODY scan, which is what the captures needed - `LodBand` appears only in
 * the failing body, never in the signature.
 */

import { CS_STD_TYPE_NAMES, csUsingNamespaces } from "./csExtraction";
import { commentTypesIn } from "./commentTypes";
import { PRELUDE_TYPES, typesNamedIn } from "./compilerDirected";
import { PY_STD_TYPE_NAMES, STD_TYPE_NAMES } from "./crossFileShape";
import { maskNonCode } from "./fimInject";
import {
  csTypesInPlay,
  goTypesInPlay,
  pyTypesInPlay,
  tsTypesInPlay,
  typesInPlay,
} from "./fimWholeBlock";
import { GO_STD_TYPE_NAMES, goImportedPackageNames, parseGoReceiverSymbol } from "./goExtraction";
import { TS_LANGUAGE_IDS, TS_STD_TYPE_NAMES } from "./tsExtraction";

export interface SpanTypesInput {
  languageId: string;
  /** The failing target's signature, when the resolver produced one. */
  signature?: string;
  docComment?: string;
  /** The failing span's text as it sits in the document, signature included. */
  code: string;
  /** Type names this round's diagnostics named (a CS0019 operand pair, a CS1061
   *  receiver). Last in the order: the compiler named them, but the span is the
   *  question. */
  diagnosticTypes?: readonly string[];
  /** The declared symbol being repaired, as the symbol provider spells it. The
   *  target is never its own collaborator: a body comment or a doc comment that
   *  backticks the name of the thing being repaired would otherwise resolve it
   *  and spend a slot of a cap, which under a cap is an eviction of something
   *  real (measured on C# and reproducing in all five languages).
   *
   *  Raw, as `ResolvedFunction.symbolName` holds it - the reduction to a bare
   *  name is this reader's job, because both callers have the symbol provider's
   *  string and neither should have to know how a language spells one. Absent
   *  keeps today's output byte for byte. */
  excludeName?: string;
}

// The static entry points a body reaches through by name. They are not the
// std CONTAINER names the extraction sets carry (those are parameter and field
// types), they are the qualifiers a body writes - `Console.WriteLine`,
// `Math.Max`, `Enumerable.Range` - and the qualifier leg below would otherwise
// take every one of them as a type to resolve. Kept local to this module: the
// extraction sets answer a different question and other legs read them.
export const STATIC_ENTRY_POINTS = new Set([
  "Console", "Math", "Convert", "Enumerable", "File", "Directory", "Path",
  "Environment", "Debug", "Trace", "Regex", "Encoding", "Thread", "Interlocked",
  "Activator", "Guid", "DateTime", "TimeSpan", "Task", "JSON", "Object",
  "Number", "Promise", "Array", "String", "Boolean", "Symbol", "Reflect",
  "System",
]);

// Rust's prelude VALUES. They are PascalCase, they sit in exactly the positions
// the body scan reads (`field: None`, `-> Self`, `Ok(x)`), and none of them is a
// type worth resolving. Measured: they were 21 of the Rust scan's 30 junk slots.
const PRELUDE_VALUES = new Set(["Some", "None", "Ok", "Err", "Self"]);

/** Every character is a capital, a digit or an underscore: `T`, `U1`, `UUID`,
 *  `MAX_LOD`. REPAIR's net, and it is deliberately the wide one.
 *
 *  Repair reads a FAILING BODY, where a shouted name is overwhelmingly a
 *  constant or a type parameter, and a candidate that resolves nothing costs a
 *  round trip inside a latency budget the developer is watching. Being wrong
 *  about `U1` there is cheap.
 *
 *  Named and exported so the other write path can see the rule rather than
 *  re-derive it. "An ALL-CAPS name is a constant, not a type" is a claim about
 *  NAMES, which binds both paths; repair honoured it and fn-gen did not,
 *  because the rule lived inside one function's filter loop where nothing else
 *  could reach it. */
export function isShoutedName(name: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(name);
}

/** SCREAMING_SNAKE_CASE: capitals with at least one underscore separating them.
 *  `MAX_LOD`, `TTL_SECS`, `GENESIS_HASH`. FN-GEN's net, and it is narrower than
 *  `isShoutedName` on purpose.
 *
 *  The two paths differ because their costs differ, and the difference is written
 *  here rather than left to drift. fn-gen mines a signature and a doc comment,
 *  where a shouted name may well be a real type: `test/blind-v7-prepare.test.cjs`
 *  P3 pins a `pub struct T` and an imported `ext::U1` both surviving the budget,
 *  and repair's wider net eats both. The underscore is what actually separates a
 *  constant from a short type name in the corpus, and every ALL-CAPS name in the
 *  237-row zero-byte population carries one.
 *
 *  fn-gen refuses a lone capital only when the signature's own generic parameter
 *  list DECLARES it, which is a fact about the signature rather than the name. */
export function isAllCapsConstant(name: string): boolean {
  return /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(name);
}

/** The names this language treats as standard library, and therefore not worth
 *  a resolver round trip. Exported for the call-owner leg, which resolves the
 *  type that OWNS a call and gets `Vec`, `Duration` and `PathBuf` as readily as
 *  it gets a repo type. */
export function stopNamesFor(languageId: string): ReadonlySet<string> {
  if (TS_LANGUAGE_IDS.has(languageId)) {
    return TS_STD_TYPE_NAMES;
  }
  if (languageId === "csharp") {
    return CS_STD_TYPE_NAMES;
  }
  if (languageId === "python") {
    return PY_STD_TYPE_NAMES;
  }
  if (languageId === "go") {
    return GO_STD_TYPE_NAMES;
  }
  return STD_TYPE_NAMES;
}

/**
 * The names the PRE-FILL refuses as a comment-named candidate, per language.
 *
 * Identical to `stopNamesFor` in four languages and DIFFERENT IN RUST, which is
 * the whole reason it exists. `stopNamesFor` answers "is this std, so not worth
 * a resolver round trip" and hands Rust `STD_TYPE_NAMES`. The pre-fill's doc and
 * comment legs hand Rust `PRELUDE_TYPES`, which also carries `None`, `Some`,
 * `Ok`, `Err` and `Self` - names that are in scope everywhere and can never be a
 * candidate.
 *
 * The delta gate has to answer the pre-fill's question and not the resolver's.
 * The census measured what the difference costs: 29 of Rust's 109 class-4
 * instances were those five words, proposed to a developer who accepts them and
 * gets nothing, because the pre-fill throws each one away the moment it is
 * backticked (the delta census, docs/architecture/tighten-doc-comment.md).
 *
 * ONE SOURCE, read by both. `fnGen.ts`'s five comment legs call this rather than
 * naming a set each, so the gate and the pre-fill cannot drift again. The values
 * are the ones those call sites already passed, so no prompt byte moves.
 */
export function prefillStopNamesFor(languageId: string): ReadonlySet<string> {
  return languageId === "rust" ? PRELUDE_TYPES : stopNamesFor(languageId);
}

function signatureTypes(languageId: string, signature: string): string[] {
  if (TS_LANGUAGE_IDS.has(languageId)) {
    return tsTypesInPlay(signature);
  }
  if (languageId === "csharp") {
    return csTypesInPlay(signature);
  }
  if (languageId === "python") {
    return pyTypesInPlay(signature);
  }
  if (languageId === "go") {
    return goTypesInPlay(signature);
  }
  return typesInPlay(signature);
}

// A PascalCase identifier is a type CANDIDATE only where the position says so.
// A bare word is not evidence: `Helper();` is a call and `var Total = 0;` is a
// local, and taking either sends the resolver after a name that is not a type.
// Rules are composed per language in `bodyPositionsFor` so syntax a language
// lacks (Go `<` comparisons, C# ternaries, non-C-family casts) cannot fire.
interface BodyPositionRule {
  re: RegExp;
  kind?: "qualifier" | "rustBrace";
}

const QUALIFIER_RULE: BodyPositionRule = {
  re: /\b([A-Z][A-Za-z0-9_]*)\s*(?:\.|::)/g,
  kind: "qualifier",
};

const NEW_RULE: BodyPositionRule = {
  // Capture the trailing type segment so `new MyNs.Widget()` and
  // `new global::MyNs.Widget()` yield `Widget` rather than the namespace
  // prefix; `NEW_QUALIFIER_PATH` handles excluding the leading segments unless
  // the span also spells them bare.
  re: /\bnew\s+(?:global\s*::\s*)?(?:[A-Z][A-Za-z0-9_]*\s*\.\s*){0,4}([A-Z][A-Za-z0-9_]*)\b/g,
};

const BRACE_LITERAL_RULE: BodyPositionRule = {
  re: /\b([A-Z][A-Za-z0-9_]*)\s*\{/g,
};

const RUST_BRACE_LITERAL_RULE: BodyPositionRule = {
  // Enum struct variants (`BugKind::Room {`, `Self::Room {`,
  // `BugKind::<u32>::Room {`) are filtered by `isRustEnumVariantPath` in linear
  // time while keeping bare `MyStruct {` and lowercase module paths.
  re: /\b([A-Z][A-Za-z0-9_]*)\s*\{/g,
  kind: "rustBrace",
};

const GO_BRACE_LITERAL_RULE: BodyPositionRule = {
  // Go composite literals attach `{` with no horizontal space (`Cursor{}`,
  // `atlas.Cursor{}`), separating them from block headers (`if cfg.Enabled {`,
  // `if err == sql.ErrNoRows {`, `switch req.Method {`).
  re: /(?<!\b[A-Z][A-Za-z0-9_]*\.)\b([A-Z][A-Za-z0-9_]*)\{/g,
};

const ANNOTATION_RULE: BodyPositionRule = {
  // The annotation colon is a SINGLE colon. `::` ends in one, so without the
  // lookbehind every Rust path segment after a `::` reads as an annotated type
  // and every enum variant in the corpus becomes a candidate: `Write`, `Read`,
  // `Relaxed`, `Leader`. 4367 slots in one 439-file crate workspace, the
  // largest single junk class measured, in the product's founding language. The
  // variant's OWNER is still taken, by the qualifier leg above.
  //
  // Stays on ONE line so Python headers do not reach across the newline into
  // the first local assignment. Tolerates borrows/pointers (`&Cursor`, `&mut
  // Cursor`) and lowercase `::` module paths (`atlas::Cursor`); `.` is excluded
  // so object literals like `{ mode: colors.Red }` do not yield enum variants.
  re: /(?<!:):[^\S\n]*(?:(?:[&*]|\b(?:mut|const|dyn|impl)\b)[^\S\n]*)*(?:[a-z_][A-Za-z0-9_]*::)*([A-Z][A-Za-z0-9_]*)\b/g,
};

const RETURN_ARROW_RULE: BodyPositionRule = {
  re: /->\s*\*?\s*&?\s*([A-Z][A-Za-z0-9_]*)\b/g,
};

const AS_CAST_RULE: BodyPositionRule = {
  re: /\bas\s+([A-Z][A-Za-z0-9_]*)\b/g,
};

const GENERIC_OPEN_RULE: BodyPositionRule = {
  // A `<` ending a line opens a generic list and means nothing else, so it may
  // cross the newline (`React.forwardRef<\n  React.ElementRef<...>`).
  re: /<\s*&?\s*([A-Z][A-Za-z0-9_]*)\b/g,
};

const GENERIC_COMMA_RULE: BodyPositionRule = {
  // Same-line only: a comma ending a line in a C# object initializer is usually
  // a property name, not a generic type argument (685 junk slots in one
  // solution).
  re: /,[^\S\n]*&?[^\S\n]*([A-Z][A-Za-z0-9_]*)\b/g,
};

const CS_CAST_RULE: BodyPositionRule = {
  // Retained in C# to preserve frozen contract blind-v55-p11 G6 (`Log(Alpha);`).
  // Dropped from Go, Python, TS/JS, and Rust, which lack C-style `(Type)x` casts.
  re: /\(\s*([A-Z][A-Za-z0-9_]*)\s*\)/g,
};

const C_DECL_RULE: BodyPositionRule = {
  // Suffixes (`?`, `[]`) bind tight to the type name so a ternary
  // (`flag ? cursor : other`, which puts a space before `?`) stays out.
  re: /\b([A-Z][A-Za-z0-9_]*)(?:\?|\[\])*\s+[a-z_][A-Za-z0-9_]*\s*[=;,)]/g,
};

const GO_DECL_RULE: BodyPositionRule = {
  // Optional lower-case package qualifier handles cross-package Go decls
  // (`var cursor atlas.Cursor`).
  re: /\b(?:var|const)\s+[A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*\s+(?:\[\])?\*?(?:[a-z_][A-Za-z0-9_]*\.)?([A-Z][A-Za-z0-9_]*)\b/g,
};

// The one position Python needs and no other language may have: a bare
// constructor CALL on the right of a binding `=`, `cursor = Cursor()`.
// Lookbehind keeps `==`, `!=`, `>=`, `<=` and augmented assignments out while
// admitting keyword arguments (`build(sink=Sink())`) and walrus (`:=`).
const PY_BINDING_CTOR_RULE: BodyPositionRule = {
  re: /(?<![=!<>+\-*/%&|^])=[^\S\n]*([A-Z][A-Za-z0-9_]*)\s*\(/g,
};

const GO_BODY_POSITIONS: BodyPositionRule[] = [
  QUALIFIER_RULE,
  GO_BRACE_LITERAL_RULE,
  GO_DECL_RULE,
];

const PY_BODY_POSITIONS: BodyPositionRule[] = [
  QUALIFIER_RULE,
  ANNOTATION_RULE,
  RETURN_ARROW_RULE,
  AS_CAST_RULE,
  PY_BINDING_CTOR_RULE,
];

const CS_BODY_POSITIONS: BodyPositionRule[] = [
  QUALIFIER_RULE,
  NEW_RULE,
  BRACE_LITERAL_RULE,
  RETURN_ARROW_RULE,
  AS_CAST_RULE,
  GENERIC_OPEN_RULE,
  GENERIC_COMMA_RULE,
  CS_CAST_RULE,
  C_DECL_RULE,
];

const TS_BODY_POSITIONS: BodyPositionRule[] = [
  QUALIFIER_RULE,
  NEW_RULE,
  BRACE_LITERAL_RULE,
  ANNOTATION_RULE,
  RETURN_ARROW_RULE,
  AS_CAST_RULE,
  GENERIC_OPEN_RULE,
  GENERIC_COMMA_RULE,
];

const RUST_BODY_POSITIONS: BodyPositionRule[] = [
  QUALIFIER_RULE,
  RUST_BRACE_LITERAL_RULE,
  ANNOTATION_RULE,
  RETURN_ARROW_RULE,
  AS_CAST_RULE,
  GENERIC_OPEN_RULE,
  GENERIC_COMMA_RULE,
];

function bodyPositionsFor(languageId: string): BodyPositionRule[] {
  if (languageId === "go") {
    return GO_BODY_POSITIONS;
  }
  if (languageId === "python") {
    return PY_BODY_POSITIONS;
  }
  if (languageId === "csharp") {
    return CS_BODY_POSITIONS;
  }
  if (TS_LANGUAGE_IDS.has(languageId)) {
    return TS_BODY_POSITIONS;
  }
  return RUST_BODY_POSITIONS;
}

// A path qualifier written in a DECLARATION position, and therefore a namespace
// for the whole span - the body's own version of what `pathQualifiersIn` does to
// a signature.
//
// `CONTAINER_TAIL` below drops the leading segments of a path three deep or
// more, so `DataModel.Enums.DataOrigin.None` loses its namespaces. A path two
// deep leaks: `Atlas.Cursor cursor = f();` came back as `[Atlas, Cursor]`, and
// `Atlas` spends a resolver round trip to resolve to nothing.
//
// A declaration is the one body position where a dotted path cannot be a member
// access, because the thing in front of the variable name is a type spelling and
// nothing else.
//
// It CAN be a nested type, though, and that is where the naive rule bit. C#
// writes `Cursor.Mode mode = ...` and the leading segment there is the owning
// TYPE, not a namespace; banning it outright dropped the receiver a span's own
// signature had already named, which is the exact failure this session exists to
// close. So the ban is conditional, and the condition is at the call site below:
// a leading segment is a container only when the span names it NOWHERE ELSE. A
// namespace is spelled as a qualifier and never as anything else, and a type
// that matters is spelled bare somewhere - in the signature, in another
// declaration, in a construction.
//
// The repetition is bounded rather than `+`. Nested `+` over a repeated group
// backtracks quadratically on a long unbroken PascalCase dot chain, and four
// segments is deeper than any real namespace path in the corpora measured.
const DECLARATION_PATH = /\b((?:[A-Z][A-Za-z0-9_]*\s*\.\s*){1,4})[A-Z][A-Za-z0-9_]*(?:\?|\[\])*[^\S\n]+[a-z_][A-Za-z0-9_]*[^\S\n]*[=;,)]/g;
const NEW_QUALIFIER_PATH = /\bnew\s+(?:global\s*::\s*)?((?:[A-Z][A-Za-z0-9_]*\s*\.\s*){1,4})[A-Z][A-Za-z0-9_]*/g;

function declarationQualifiersIn(masked: string): Set<string> {
  const out = new Set<string>();
  for (const pattern of [DECLARATION_PATH, NEW_QUALIFIER_PATH]) {
    for (const m of masked.matchAll(pattern)) {
      for (const segment of m[1].split(".")) {
        const name = segment.trim();
        if (name !== "") {
          out.add(name);
        }
      }
    }
  }
  return out;
}

// Return the index of the matching `open` delimiter scanning backward from
// `closeIndex`, or -1 when unbalanced.
function skipBalancedBackward(
  text: string,
  closeIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  for (let i = closeIndex; i >= 0; i--) {
    const ch = text[i];
    if (ch === close) {
      depth++;
    } else if (ch === open) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

// Reject `Name.` when it sits inside a member chain rooted at a lowercase
// identifier (`order.Customer.Name`, `req.Header.Get`, `this.Config.Mode`),
// optional/non-null member operators (`?.`, `!.`), bracketed indexers
// (`items[0].Header.Get`), or call results (`GetOrder().Customer.Name`), while
// keeping PascalCase-rooted chains (`LodBand.Regional`, `MyNs.MyType.Create()`).
function isLowercaseRootMemberChain(masked: string, nameStart: number): boolean {
  let pos = nameStart;
  while (pos > 0) {
    let i = pos - 1;
    while (i >= 0 && /\s/.test(masked[i])) {
      i--;
    }
    if (i < 0 || masked[i] !== ".") {
      break;
    }
    if (i > 0 && (masked[i - 1] === "." || masked[i - 1] === ":")) {
      return false;
    }
    i--;
    if (i >= 0 && (masked[i] === "?" || masked[i] === "!")) {
      i--;
    }
    while (i >= 0 && /\s/.test(masked[i])) {
      i--;
    }
    while (i >= 0 && (masked[i] === "]" || masked[i] === ")")) {
      if (masked[i] === ")") {
        // A call result before `.Name.` is always a value receiver.
        return skipBalancedBackward(masked, i, "(", ")") >= 0;
      }
      const openIdx = skipBalancedBackward(masked, i, "[", "]");
      if (openIdx < 0) {
        return false;
      }
      i = openIdx - 1;
      while (i >= 0 && /\s/.test(masked[i])) {
        i--;
      }
    }
    if (i < 0 || !/[A-Za-z0-9_$]/.test(masked[i])) {
      break;
    }
    const segEnd = i + 1;
    while (i >= 0 && /[A-Za-z0-9_$]/.test(masked[i])) {
      i--;
    }
    const segStart = i + 1;
    const seg = masked.slice(segStart, segEnd);
    if (i >= 1 && masked[i] === ":" && masked[i - 1] === ":") {
      return false;
    }
    if (/^[a-z_$]/.test(seg)) {
      return true;
    }
    if (!/^[A-Z]/.test(seg)) {
      return false;
    }
    pos = segStart;
  }
  return false;
}

// Reject Rust enum struct variants (`BugKind::Room {`, `Self::Room {`,
// `BugKind::\n  Room {`, `BugKind::<u32>::Room {`) while keeping bare
// `MyStruct {` and lowercase module paths (`mod_a::MyStruct {`).
function isRustEnumVariantPath(masked: string, nameStart: number): boolean {
  let i = nameStart - 1;
  while (i >= 0 && /\s/.test(masked[i])) {
    i--;
  }
  if (i < 1 || masked[i] !== ":" || masked[i - 1] !== ":") {
    return false;
  }
  i -= 2;
  while (i >= 0 && /\s/.test(masked[i])) {
    i--;
  }
  if (i < 0) {
    return false;
  }
  // Rust module paths cannot carry generic arguments, so any `>::` before
  // `Name {` marks a turbofish enum/type variant.
  if (masked[i] === ">") {
    return true;
  }
  if (!/[A-Za-z0-9_]/.test(masked[i])) {
    return false;
  }
  const segEnd = i + 1;
  while (i >= 0 && /[A-Za-z0-9_]/.test(masked[i])) {
    i--;
  }
  return /^[A-Z]/.test(masked.slice(i + 1, segEnd));
}

// A CONTAINER, not a type: what sits at this offset is followed by a separator
// AND the name after that separator is followed by another one, so the match is
// a leading segment of a longer path. `DataModel.Enums.DataOrigin.None` names
// one type and two namespaces, and a namespace resolves to nothing while
// holding a budget slot the type needed - measured on a real C# solution,
// `DataModel` took 45 candidate slots and `Enums` 19, and in the repair surface
// those two evicted the collaborator carrying the fix.
//
// The test is applied to every position rather than to the qualifier leg alone,
// because a path arrives through several of them: `Dictionary<string,
// DataModel.Cosmos.Monitor>` reaches the same junk through the generic-argument
// comma.
//
// The path's TAIL is deliberately left alone. `Regional` in `LodBand.Regional`
// is a member, not a segment, and nothing local to the text tells it apart from
// the `Monitor` in `DataModel.Cosmos.Monitor` - so the rule is the last
// QUALIFIER wins, which keeps the enum in capture A and gives up the last
// segment of a namespace-qualified type spelling.
//
// Sticky rather than a slice: this runs once per match over whole production
// files, and slicing the masked text at each one is quadratic.
const CONTAINER_TAIL = /\s*(?:\.|::)\s*[A-Za-z_][A-Za-z0-9_]*\s*(?:\.|::)/y;

function isPathContainer(masked: string, nameEnd: number): boolean {
  CONTAINER_TAIL.lastIndex = nameEnd;
  return CONTAINER_TAIL.test(masked);
}

// The declared name blanked out of a signature. A C# method name is PascalCase
// and walks straight into a type scan (`public T Pick<T>(...)` offers `Pick`),
// which is the defect `typesNamedIn`'s excludeName closes for fn-gen; the span
// leg has no symbol name to be handed, so it reads the name off the signature
// itself: the identifier that opens the parameter list, generic clause and all.
function withoutDeclaredName(signature: string): string {
  const pattern = /([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^()<>]*>)?\s*\(/g;
  for (const m of signature.matchAll(pattern)) {
    // A KEYWORD in front of the paren is not the declared name. Go's receiver
    // clause puts one there (`func (t Tile) Encloses(o Tile) bool`), so a reader
    // that stops at the first paren blanks `func` and leaves the method name in
    // the scan, where Go's PascalCase exports then read as types. Measured at 38
    // percent junk before this loop looked past the keyword.
    if (DECLARATION_KEYWORDS.has(m[1])) {
      continue;
    }
    const at = (m.index ?? 0) + m[0].indexOf(m[1]);
    return signature.slice(0, at) + " ".repeat(m[1].length) + signature.slice(at + m[1].length);
  }
  return signature;
}

// The words that can sit immediately before a parameter list without being the
// declared name: a declaration keyword, or a control-flow header's own word.
const DECLARATION_KEYWORDS = new Set([
  "func", "fn", "def", "function", "class", "struct", "enum", "interface",
  "record", "async", "await", "return", "if", "for", "while", "switch", "catch",
  "foreach", "using", "lock", "new", "public", "private", "protected", "internal",
  "static", "override", "virtual", "abstract", "sealed", "partial", "extern",
]);

// Every name the SIGNATURE writes as a path QUALIFIER, and therefore a
// namespace or a module for the whole span.
//
// A signature is the one place in a span where a dotted path is never a member
// access: `public DataModel.Enums.ThreatLevel GetThreatLevel(EventMetadata m)`
// is one type spelled the long way. The per-language signature legs read it as
// three, and on the real C# solution that put `DataModel` and `Enums` into two
// of the four budget slots and dropped `ICommonDpmEvent`, which carried the fix
// the round needed. The body scan cannot use this rule (there `LodBand.Regional`
// is a member access and the qualifier is the type), so the signature's answer
// is banned across the whole span instead: a name that is a namespace in the
// header is not a type three lines further down.
const SIGNATURE_QUALIFIER = /\b([A-Z][A-Za-z0-9_]*)\s*(?:\.|::)/g;

export function pathQualifiersIn(signature: string): Set<string> {
  const out = new Set<string>();
  for (const m of signature.matchAll(SIGNATURE_QUALIFIER)) {
    out.add(m[1]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The candidate leg: a type named only through an import-QUALIFIED selector
// (`pkg.Type`, `Namespace.Type`) in the signature, doc or body — the leg
// typesFromUses / tsTypesFromImports cannot have, because a Rust `use` / TS
// `import` clause spells the type name and a Go import spells a package PATH,
// a C# `using` a NAMESPACE. Neither ever contains a type name, so the file's
// import block only answers a narrower question here: is a qualifier the code
// actually wrote a REAL one. That is what tells `cobra.Command` (a package
// selector) from `resp.StatusCode` (a local variable's field) or
// `Newtonsoft.Json.Linq.JObject` from three segments of ordinary prose — text
// alone cannot, and admitting every capitalized dotted chain would readmit
// exactly the noise the comment-scan work spent a session refusing.
//
// Unqualified names are explicitly out of scope: goTypesInPlay / typesNamedIn
// / referencedLocalSymbols already cover a bare mention (including, for Go, a
// same-package export named with no qualifier at all — Go forbids importing
// your own package, so a bare name can never be mistaken for a qualified one
// here). Body text is read through maskNonCode first, so a qualifier spelled
// inside a comment or a string literal is never mined as a real reference.
// ---------------------------------------------------------------------------

const GO_QUALIFIED_USAGE = /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Z][A-Za-z0-9_]*)\b/g;

// An adversarial review pinned this
// (test/review-v40-p3-qualified-usage-adversarial.test.cjs): a real import
// name is not proof that a given `pkg.Name` occurrence actually resolves to
// the package — a local variable or parameter can shadow the import
// identifier (`strings := MyLocalType{}` then `strings.Foo` names the LOCAL
// value's field, not the `strings` package's `Foo`). This is a
// candidate-gathering leg with an existing "can't confidently tell, don't
// surface it" convention (the no-matching-import case above); shadowing gets
// the same treatment, not real scope resolution.
// Deliberately conservative and whole-body (not just text ahead of the
// occurrence): a missed real candidate here is a wash against this leg's
// zero pre-session baseline, while mining a shadowed name is a regression —
// worse than before this leg existed, `resolveTypeCursorByName`'s exact-name
// `workspace/symbol` lookup can now anchor it to some unrelated real type
// elsewhere in the workspace and inject that type's shape as if it were
// relevant. Over-refusing is the intended failure mode.
function goQualifierIsLocal(qualifier: string, text: string): boolean {
  const q = qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `qualifier := ...` (also `qualifier, other := ...`, the LHS naming it
  // first) — a short var decl target.
  if (new RegExp(`(?:^|[^.\\w])${q}\\s*(?:,\\s*[A-Za-z_]\\w*\\s*)*:=`, "m").test(text)) {
    return true;
  }
  // `var qualifier ...` — a single or first-in-a-list `var` decl, including
  // one line inside a grouped `var ( ... )` block.
  if (new RegExp(`\\bvar\\s+${q}\\b`, "m").test(text)) {
    return true;
  }
  // `qualifier Type` starting a parameter, receiver, or a later name in a
  // var/param list (`(qualifier *T)`, `other, qualifier Type`).
  if (new RegExp(`(?:^|[(,])\\s*${q}\\s+[A-Za-z_*[]`, "m").test(text)) {
    return true;
  }
  return false;
}

/** The types named only through a real package selector (`cobra.Command`) in
 *  the signature, doc comment and body — the Go candidate leg. `fullText`
 *  supplies the file's own import block (`goImportedPackageNames`); a
 *  qualifier that names no real import (a local variable, a struct field
 *  holder) never admits its selector's tail as a candidate — and neither does
 *  one that DOES name a real import but is locally shadowed at some point in
 *  the signature/body (`goQualifierIsLocal`). Pure, first-seen order,
 *  GO_STD_TYPE_NAMES excluded like every other Go leg. */
export function goTypesFromQualifiedUsage(
  signature: string,
  docComment: string | undefined,
  spanText: string,
  fullText: string,
): string[] {
  const imports = goImportedPackageNames(fullText);
  if (imports.size === 0) {
    return [];
  }
  const maskedSignature = maskNonCode(signature);
  const maskedSpanText = maskNonCode(spanText);
  const shadowText = `${maskedSignature}\n${maskedSpanText}`;
  const shadowCache = new Map<string, boolean>();
  const isShadowed = (qualifier: string): boolean => {
    let cached = shadowCache.get(qualifier);
    if (cached === undefined) {
      cached = goQualifierIsLocal(qualifier, shadowText);
      shadowCache.set(qualifier, cached);
    }
    return cached;
  };
  const seen = new Set<string>();
  const out: string[] = [];
  const scan = (text: string) => {
    for (const m of text.matchAll(GO_QUALIFIED_USAGE)) {
      const [whole, qualifier, name] = m;
      // S40-3: `pkg.NewFlagSet(` is a CALL. Every exported Go identifier
      // capitalizes, so without this ~90% of mined names were functions and
      // consts, each burning a live workspace/symbol round trip and a share
      // of the resolve caps. A name immediately followed by `(` never
      // reaches the lookup. A type CONVERSION (`pkg.Type(v)`) is
      // call-shaped too and is knowingly refused with them - measured on
      // the clean v42 corpus (spike-0-ceiling.cjs): round trips halved
      // (2.34 -> 1.10 per row) and the ceiling held 17.8% (497 -> 495 of
      // 2787 needed-type hits; the two lost are conversions).
      if (text[(m.index ?? 0) + whole.length] === "(") {
        continue;
      }
      if (!imports.has(qualifier) || seen.has(name) || GO_STD_TYPE_NAMES.has(name) || isShadowed(qualifier)) {
        continue;
      }
      seen.add(name);
      out.push(name);
    }
  };
  scan(maskedSignature);
  scan(docComment ?? "");
  scan(maskedSpanText);
  return out;
}

// Same shadowing hole as goQualifierIsLocal above, C# shape: a dotted
// chain's LEADING segment (`Newtonsoft.Json.Linq.JObject`'s `Newtonsoft`) is
// the only part that is ever an actual identifier lookup — `Json`, `Linq`
// are member-access tokens under it, never independently shadowable — so
// only that leading segment needs the check. Same conservative, whole-body,
// over-refuse-rather-than-mis-anchor stance.
const CS_NON_TYPE_KEYWORDS = new Set([
  "return", "new", "await", "throw", "yield", "case", "else",
  "in", "is", "as", "if", "while", "for", "foreach", "using",
  "lock", "switch", "out", "ref", "typeof", "nameof",
]);

function csQualifierIsLocal(qualifier: string, text: string): boolean {
  const q = qualifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `var qualifier = ...` — a local declared with `var`.
  if (new RegExp(`\\bvar\\s+${q}\\b`, "m").test(text)) {
    return true;
  }
  // `Type qualifier` starting a parameter, field or local decl — anchored at
  // a statement/list boundary (line start, or right after `(`, `,`, `;`,
  // `{`) so a plain member-access chain (`x.Namespace.Foo`) never matches.
  // Statement/expression keywords (`return MyNs.Widget`, `new MyNs.Widget()`)
  // never declare a local named `qualifier`.
  const declRe = new RegExp(`(?:^|[({,;])\\s*([A-Za-z_][A-Za-z0-9_.<>[\\]]*)\\s+${q}\\b`, "gm");
  for (const m of text.matchAll(declRe)) {
    if (!CS_NON_TYPE_KEYWORDS.has(m[1])) {
      return true;
    }
  }
  return false;
}

/** The types named only through a fully-qualified reference
 *  (`Newtonsoft.Json.Linq.JObject`) in the signature, doc comment and body —
 *  the C# candidate leg. `fullText` supplies the file's own plain `using`
 *  namespaces (`csUsingNamespaces`); a dotted chain is walked segment by
 *  segment and admits the FIRST segment after the longest prefix that matches
 *  a real `using` — so `Newtonsoft.Json.Linq.JObject.Parse(x)` still yields
 *  `JObject`, not the method call one segment further in, and a chain matching
 *  no `using` at all (an ordinary member-access chain on a local) admits
 *  nothing. A chain whose LEADING segment is locally shadowed
 *  (`csQualifierIsLocal` — a var/parameter/field sharing the namespace's first
 *  segment name) is refused the same way. Pure, first-seen order,
 *  CS_STD_TYPE_NAMES excluded like every other C# leg. */
export function csTypesFromQualifiedUsage(
  signature: string,
  docComment: string | undefined,
  spanText: string,
  fullText: string,
): string[] {
  const namespaces = csUsingNamespaces(fullText);
  if (namespaces.size === 0) {
    return [];
  }
  const maskedSignature = maskNonCode(signature);
  const maskedSpanText = maskNonCode(spanText);
  const shadowText = `${maskedSignature}\n${maskedSpanText}`;
  const shadowCache = new Map<string, boolean>();
  const isShadowed = (qualifier: string): boolean => {
    let cached = shadowCache.get(qualifier);
    if (cached === undefined) {
      cached = csQualifierIsLocal(qualifier, shadowText);
      shadowCache.set(qualifier, cached);
    }
    return cached;
  };
  const seen = new Set<string>();
  const out: string[] = [];
  const chain = /\b[A-Z][A-Za-z0-9_]*(?:\.[A-Z][A-Za-z0-9_]*)+\b/g;
  const scan = (text: string) => {
    for (const m of text.matchAll(chain)) {
      const segs = m[0].split(".");
      if (isShadowed(segs[0])) {
        continue;
      }
      // Longest prefix first: the common case is a `using` naming the type's
      // full immediate namespace, and checking short-to-long would let a rare
      // top-level `using Newtonsoft;` steal the match and mine "Json" (a
      // deeper namespace segment) as if it were the type.
      for (let k = segs.length - 1; k >= 1; k--) {
        if (!namespaces.has(segs.slice(0, k).join("."))) {
          continue;
        }
        const name = segs[k];
        // S40-3, the Go leg's guard in C# shape: `Ns.Method(` is a call, not
        // a type, and mining it burns the same live lookup. The one
        // call-shaped occurrence C#'s grammar PROVES is a type - `new
        // Ns.Type(` - is exempt; Go has no such form, so the two legs differ
        // by exactly what the language guarantees.
        const nameEnd = (m.index ?? 0) + segs.slice(0, k + 1).join(".").length;
        if (text[nameEnd] === "(" && !/\bnew\s+(?:global\s*::\s*)?$/.test(text.slice(0, m.index ?? 0))) {
          break;
        }
        if (!seen.has(name) && !CS_STD_TYPE_NAMES.has(name) && name.length > 1) {
          seen.add(name);
          out.push(name);
        }
        break; // the longest real-namespace prefix wins; further segments are member access, never a second type
      }
    }
  };
  scan(maskedSignature);
  scan(docComment ?? "");
  scan(maskedSpanText);
  return out;
}

/** The PascalCase type candidates the span's BODY names, first-seen order. Read
 *  over comment- and string-masked text: a type named only in a comment is not
 *  in play, and a name inside a string literal is data. */
function bodyTypes(
  code: string,
  languageId: string,
): {
  names: string[];
  /** The leading segments of every declaration-position path. CANDIDATE
   *  containers, not decided ones: the caller drops the ones the span names some
   *  other way. */
  qualifiers: Set<string>;
  /** The names this scan found somewhere OTHER than as a path qualifier. A name
   *  in here is spelled bare somewhere in the body, which is what a namespace
   *  never is. */
  spelledBare: Set<string>;
} {
  const masked = maskNonCode(code);
  const qualifiers = declarationQualifiersIn(masked);
  const positions = bodyPositionsFor(languageId);
  const hits: Array<{ at: number; name: string }> = [];
  const spelledBare = new Set<string>();
  for (const rule of positions) {
    for (const m of masked.matchAll(rule.re)) {
      const at = (m.index ?? 0) + m[0].lastIndexOf(m[1]);
      if (isPathContainer(masked, at + m[1].length)) {
        continue;
      }
      if (
        rule.kind === "qualifier" &&
        m[0].endsWith(".") &&
        isLowercaseRootMemberChain(masked, at)
      ) {
        continue;
      }
      if (rule.kind === "rustBrace" && isRustEnumVariantPath(masked, at)) {
        continue;
      }
      if (rule.kind !== "qualifier") {
        spelledBare.add(m[1]);
      }
      hits.push({ at, name: m[1] });
    }
  }
  hits.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of hits) {
    if (!seen.has(h.name)) {
      seen.add(h.name);
      out.push(h.name);
    }
  }
  return { names: out, qualifiers, spelledBare };
}

/**
 * The span's types-in-play: what the repair round discloses, in priority order.
 *
 * 1. the signature's own types, through the language's existing leg;
 * 2. the types the BODY names in a type position;
 * 3. the backticked identifiers in the span's own COMMENTS;
 * 4. the doc comment's backticked identifiers;
 * 5. the types the diagnostics named.
 *
 * Deduped first-seen, std/prelude names and bare single letters dropped
 * throughout. A caller that hands garbage gets an empty list, never a throw.
 */
export function spanTypesInPlay(input: SpanTypesInput): string[] {
  const stop = stopNamesFor(input.languageId);
  // The target's own name, reduced to what a prose leg can match. Both legs
  // below already take an `excludeName` and both were being handed `undefined`;
  // this is the wire, not a new rule. `resolvePrefill` already has it
  // (`fnGen.ts:2524` hands `resolved.symbolName` to `lang.candidates`),
  // applied to these same two legs and no others.
  //
  // GO IS REDUCED HERE and the other four are not, because gopls names a method
  // symbol `(*Stripe).Summarize`. The exclusion inside both legs is
  // `excludeName?.match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0]`, which answers undefined
  // on a leading `(` - measured on `(*Stripe).Summarize` and
  // `(Tile).SubtendedChildren` - so an unreduced Go symbol name excludes
  // NOTHING. The MEMBER is what is dropped, never the receiver:
  // `goPrioritizedTypes` (`fnGen.ts:5012`) makes the same reduction for the same
  // reason, and `Stripe` is a real collaborator the round wants disclosed.
  const excludeName =
    typeof input.excludeName === "string" && input.excludeName !== ""
      ? input.languageId === "go"
        ? (parseGoReceiverSymbol(input.excludeName)?.member ?? input.excludeName)
        : input.excludeName
      : undefined;
  const signature = typeof input.signature === "string" ? input.signature : "";
  const code = typeof input.code === "string" ? input.code : "";
  // Both legs are read BEFORE the filter, because the body's namespaces ban a
  // name for the whole span, the signature leg included. A name that is a
  // namespace in a declaration is not a type two lines above it either.
  const body = bodyTypes(code, input.languageId);
  const sigTypes = signature !== "" ? signatureTypes(input.languageId, withoutDeclaredName(signature)) : [];
  const namespaces = pathQualifiersIn(signature);
  // The conditional half of the declaration-path ban. `Atlas.Cursor cursor` is a
  // namespace and a type; `Cursor.Mode mode` is a type and its nested type. Text
  // cannot tell the two apart at the path, so the tie is broken everywhere ELSE
  // in the span: a leading segment the span also spells bare - in the signature,
  // in another declaration, in a construction - is a type and stays.
  const spelledBare = new Set([...sigTypes, ...body.spelledBare]);
  for (const q of body.qualifiers) {
    if (!spelledBare.has(q)) {
      namespaces.add(q);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  const take = (names: readonly string[]): void => {
    for (const name of names) {
      if (
        typeof name !== "string" ||
        name === "" ||
        seen.has(name) ||
        stop.has(name) ||
        namespaces.has(name) ||
        STATIC_ENTRY_POINTS.has(name) ||
        PRELUDE_VALUES.has(name) ||
        // `isShoutedName` subsumes the lone capital, so this is repair's rule
        // whole and unchanged: same names refused, same order, same output.
        isShoutedName(name) ||
        !/^[A-Z][A-Za-z0-9_]*$/.test(name)
      ) {
        continue;
      }
      seen.add(name);
      out.push(name);
    }
  };
  take(sigTypes);
  take(body.names);
  // The BODY COMMENT's backticked names. The body scan above ran on `maskNonCode`
  // output, which blanks comments by construction, so this is the one leg that
  // reads what the developer wrote in prose inside the span.
  //
  // Above the doc comment on purpose: in a repair round the span is the failing
  // evidence and the doc is the older statement of intent.
  //
  // Nothing is subtracted from this leg. An earlier version held the doc's own
  // names back so the doc could not be promoted a tier by the span sweeping the
  // doc comment in, and the premise was wrong twice over. `resolveFunctionAtCursor`
  // normalizes the head, so `code` starts at the declaration and the doc is
  // trivia above it; and when a language server DOES report a range that swallows
  // the doc (the state `oracleSurface` logs a span-line range to catch), the two
  // tiers are adjacent with nothing between them, so merging them reorders
  // nothing else. What the subtraction did cost was real: a type the developer
  // named in BOTH the doc and a body comment ranked below one they named once.
  take(commentTypesIn(code, input.languageId, excludeName, stop));
  if (typeof input.docComment === "string" && input.docComment !== "") {
    // The doc leg only: the signature was already read by its own language's
    // leg above, and `typesNamedIn` would re-scan it under the Rust rules. The
    // stop set is this language's too, or a C# doc naming `Result` loses it to
    // Rust's prelude before the language's own filter ever runs.
    take(typesNamedIn("", input.docComment, excludeName, stop));
  }
  take(input.diagnosticTypes ?? []);
  return out;
}
