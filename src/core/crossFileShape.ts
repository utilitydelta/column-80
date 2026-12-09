/**
 * The cross-file/cross-crate edge resolver.
 *
 * At a type reference, `definition()` locates the def site (in ANY file or
 * crate); `hoverSurface` reads its fields and `membersOfType` its methods;
 * the walk recurses on local field-types to a bounded depth. This is the ONE
 * rust-analyzer-backed shape resolver every generation path unifies onto — it
 * carries the same-file struct map across the file/crate boundary by wiring
 * `definition()`, which both transports implement.
 *
 * The compiler-directed invariant, extended cross-boundary: the resolver NEVER
 * invents. Every field and method it emits traces to a rust-analyzer resolution
 * of a real definition — `hoverSurface` for fields (RA-indexed, does not need
 * the def file open), `membersOfType` for methods (documentSymbol, DOES need it
 * open). Recursion re-anchors at the FIELD'S OWN type token inside the parent
 * struct body and lets `definition()` resolve it in the parent's scope, so a
 * DIFFERENT type that happens to share the field-type's bare name (a shadowing
 * inner-module type) is never walked into by mistake — the wrong-type inject.
 * A field-type it cannot anchor/resolve is a stop edge, recorded in `dropped`
 * (never silent), never a guess.
 *
 * Oracles: test/fixtures/autocontext-scout/expected-derivation.json (fidelity)
 * and test/fixtures/autocontext-collision/ (the wrong-type regression).
 */

import {
  CompletionMember,
  MEMBER_CAP,
  SourceCursor,
  SurfaceExtractor,
  renderMemberSignatures,
} from "./extraction";
import { StructResolution } from "./dataShape";
import { LanguageVisibility, TargetScope, VisibilityContext } from "./memberVisibility";
import { ReturnStyle, producesType } from "./receiver";
import {
  TS_LANGUAGE_IDS,
  TS_STD_TYPE_NAMES,
  parseTsHoverFields,
  tsFieldTypeCursor,
  tsRenderDerivedDef,
} from "./tsExtraction";
import {
  CS_STD_TYPE_NAMES,
  csFieldTypeCursor,
  csFieldsFromMembers,
  csQualifyStatics,
  csRenderDerivedDef,
  csSignatureRefTypes,
} from "./csExtraction";
import {
  pyClassBodyLineRange,
  pyEnumBaseDecl,
  pyFieldTypeCursor,
  pyFieldsFromMembers,
  pyRenderDerivedDef,
} from "./pyExtraction";
import { GO_STD_TYPE_NAMES, goElideDef, goFieldTypeCursor, parseGoHoverFields } from "./goExtraction";
import { isBareTraitHover, recoverElidedSurface, recoverTraitSurface } from "./rustHoverRecovery";
import { hoverDeclaresDataType, isInsideMacroInvocation, macroMembersViaPath } from "./macroMembers";

// The recovery lives in its own module (a character-level Rust scanner with its
// own comment/attribute scrubber, and this file already carries the walk, four
// languages' hooks and the renderers). Re-exported here because THIS is the
// facade every consumer of the derived shape already imports.
export {
  isBareTraitHover,
  recoverElidedSurface,
  recoverTraitSurface,
  surfaceStillTruncated,
} from "./rustHoverRecovery";

/** The shape derived for ONE type. `fields` are the struct's fields (member name
 *  + the field type AS WRITTEN, e.g. `entries` / `Vec<LineItem>`), matching the
 *  literal form in expected-derivation.json. `methods` are rendered inherent-
 *  method signatures (`net_minor_units(&self) -> u64`). `methodsResolved` reports
 *  ONLY that file-local member enumeration ran against the opened def file — NOT
 *  that every method exists: an `impl` block in a DIFFERENT file from the struct
 *  is file-scoped-invisible to `membersOfType` and silently absent (a known
 *  limitation; cross-file impl union is deferred). false means the def file could
 *  not be opened, so methods are unknown and the type degraded to hover-only
 *  field shape — the honest cross-crate caveat. */
export interface DerivedType {
  name: string;
  /** The rust-analyzer hover signature of the type (`pub struct Order {
   *  pub reference: String, ... }`) — the data-shape block emits this so the
   *  injected struct text stays byte-identical to the prefill (which reads this
   *  same field). "" when hover did not resolve (a cross-crate hover-only miss);
   *  renderDerivedDef then synthesizes from `fields`.
   *
   *  Verbatim except for ONE rewrite: a Rust enum's elided tuple-variant
   *  payloads are restored from the definition source by `recoverElidedSurface`
   *  (`rustHoverRecovery.ts`), which refuses unless the source proves the
   *  answer. Nothing else edits it.
   *
   *  This cite named a symbol that has never existed anywhere in `src/`. The
   *  dead name is not repeated here: a phantom spelled in a comment is what a
   *  grep finds. */
  signature: string;
  fields: Array<{ name: string; typeName: string }>;
  /** A Rust enum's VARIANT PAYLOAD types, one entry per (variant, payload text)
   *  - `Paid(Receipt)` and `Refunded { amount: Money }` both land here, keyed by
   *  the variant name so the edge can be anchored on the variant's own line.
   *
   *  SEPARATE FROM `fields`, deliberately and measurably. Roughly twenty sites
   *  read `fields`, two of them the shape-path admission gates at
   *  `fnGen.ts:1812` and `fnGen.ts:3654`; putting a payload there would move an
   *  enum through a different door and shift the shed sets, the narrowing sets
   *  and four renderers with it. Three places read THIS field instead: the
   *  walk's enqueue loop, the `D_MAX` frontier loop, and `toResolveStruct`,
   *  which is the one seam the data-shape render takes its walkable edges from.
   *
   *  Absent for every type that is not a Rust enum carrying payloads, which is
   *  every type in the four hooked languages: they set their own `parseFields`
   *  and never reach this parse. */
  variantPayloads?: Array<{ name: string; typeName: string }>;
  methods: string[];
  methodsResolved: boolean;
  /** Members this type HAS that the signature fan-out's caps left bare, so the
   *  renderer dropped them. Present only when a cap actually cut something.
   *
   *  The block is a "use these exact names" surface, and a member missing from
   *  it reads as a member the type does not have. The walk already names every
   *  type it drops; this is the same promise one level down, for the members of
   *  a type it kept. Without it a 38-member Python class ships 31 members and
   *  nothing anywhere says which seven went. */
  cappedMembers?: Array<{ name: string; cause: "count" | "budget" | "unusable" }>;
  /** The URI of the file the type is DEFINED in (from `definition()`). Feeds the
   *  import-path hint so a blind test imports the type from where it lives
   *  instead of guessing `crate::` root. Undefined only on a synthesized type. */
  defUri?: string;
  /** For a Rust type alias (`type X = Target<..>`): the RHS head identifier the
   *  walk chased and resolved (tier 2). Present only when the chase anchored a
   *  cursor on the target ident in the alias's own decl line - the def-site-hop
   *  mechanism (spike-3b/3c: members resolve only from the target's def site).
   *  Rendering follows it as one extra data-shape edge, and the alias's method
   *  list is the target's, because a value of the alias type calls exactly
   *  those. Absent for every non-alias type: zero rendered bytes move. */
  aliasTarget?: string;
}

/** The bound on the cross-file walk. D_MAX is graph distance from the root
 *  (Order->Customer->Address is depth 2); N_MAX caps total distinct types so the
 *  payload cannot blow up geometrically. Mirrors dataShape.ts's bound, keeping
 *  the walk tightly scoped and selective. */
export interface CrossFileBound {
  D_MAX: number;
  N_MAX: number;
  /** The per-node FIELD fan-out the caller's renderer applies, when the caller
   *  can prove its renderer will never use a child past it. OPT-IN, and absent
   *  means the gather queues every field candidate, unchanged.
   *
   *  WHY IT EXISTS, measured (docs/architecture/surface-injection.md, "The hover
 *  fan-out").
   *  The gather buys one `definition()`, one hover and one `documentSymbol` per
   *  collaborator. `walkDataShape`, which renders the block, walks at most
   *  `B_MAX` distinct local field types per node - so on the real Go corpus 31
   *  of 117 gathered types (26%) sat outside the RENDER'S OWN BFS and no budget
   *  at any stop could ever have spent them. On `pgx.Conn` that is 11 of 26
   *  types, and those round trips are not cheap: a hover into a package gopls
   *  has not type-checked measured 71ms and 76ms where a warm one measures
   *  0.15ms, so a type nobody will read can cost a package load.
   *
   *  THE RULE IS COMMIT-COUNTED, not queue-counted, and the difference is what
   *  makes it surface-preserving. `walkDataShape` walks the first `B_MAX`
   *  distinct LOCAL field types at a node, and local means "the gather emitted
   *  it" - so a candidate that fails to resolve costs the renderer no slot. A
   *  cap counted at push time would spend slots on failures and lose types the
   *  render wanted; counted on the children that actually EMIT, the gather stops
   *  at exactly the set the render can reach. Where the two can differ at all
   *  they differ in the safe direction: a child another node emitted between the
   *  push and the dequeue is skipped here without spending a slot, where the
   *  render would have spent one, so the gather is a superset and never a
   *  subset.
   *
   *  Only a caller whose renderer applies the same cap may pass it. C# renders a
   *  MEMBER BLOCK for every type in the shape, reachable by the render's field
   *  BFS or not, so C# would lose prompt bytes; it passes nothing. FIM passes
   *  nothing either - it is not this session's to move. */
  B_MAX?: number;
}

/** The derived shape: every reachable type keyed by name, plus the reachable
 *  type names NOT emitted (a bound cap OR an unresolvable/unanchorable edge) —
 *  never silent, and guaranteed disjoint from the emitted set. */
export interface CrossFileShape {
  types: Map<string, DerivedType>;
  dropped: string[];
  /** The root type's members removed by the construction narrowing, with their
   *  names and kinds intact, so the caller can say how many left and why. Absent
   *  unless the walk ran at a construction target. */
  narrowed?: CompletionMember[];
  /** The members removed by the VISIBILITY pass, each with the type it belonged
   *  to - the walk reaches more than one. Kept apart from `narrowed` because the
   *  two filters argue in opposite directions, and a caller that cannot tell them
   *  apart sends its reader hunting in the wrong subsystem. Absent unless the walk
   *  was given a visibility rule. */
  hidden?: Array<{ type: string; member: CompletionMember }>;
  /** Types a field at the DEPTH FRONTIER named, that the bound refused to expand.
   *  Not `dropped`: dropped means a cap refused a type the walk was ready to
   *  resolve, this means the walk never asked. Absent when the frontier named
   *  nothing new, so "the walk expanded everything it saw" and "the walk saw
   *  nothing" stay different answers. */
  frontier?: string[];
  /** Types the walk found to be macro-generated (the outline saw no members and
   *  the definition sits inside a macro invocation), with where completion was
   *  asked for their members. Rust only. Absent when no such type was reached,
   *  so a caller owes a channel line exactly when this is present. */
  macroGenerated?: MacroGeneratedNote[];
}

/** One macro-generated type and what the path fallback found for it. */
export interface MacroGeneratedNote {
  type: string;
  /** The existing `Type::` path completion was asked at; absent when none exists. */
  pathAt?: SourceCursor;
  /** Inherent members completion listed there. */
  memberCount: number;
  /** References read looking for the path. */
  searched: number;
  /** The reference search came back empty (cancelled or not ready), so neither
   *  a path nor its absence is known. Not a "no path" answer. */
  unavailable?: true;
}

/** The visibility pass as the resolver takes it: the language's rule and its
 *  exempt scope, plus where the TARGET sits. The target half is what decides
 *  whether the rule runs for a given type at all - a member of a type the target
 *  is already inside is callable whatever its modifier says. */
export interface VisibilityPass extends LanguageVisibility {
  target: TargetScope;
}

/** Open the file at `uri` in the resolver's rust-analyzer session and return its
 *  text. Cross-file/crate resolution needs the definition's file open for
 *  membersOfType, and the resolver reads the text to locate the field-type
 *  reference cursor for the recursive walk. Returns undefined when the file
 *  cannot be opened (methods degrade to unknown; the walk cannot descend). */
export type FileOpener = (uri: string) => Promise<string | undefined>;

/** std/library container and wrapper types that are never a local struct to walk
 *  into: their PascalCase names appear in field types but resolving them is
 *  noise (and definition() would leave the crate). Primitives are lower-case and
 *  excluded by the PascalCase candidate filter already. */
export const STD_TYPE_NAMES = new Set([
  "String", "Vec", "Box", "Option", "Result", "Rc", "Arc", "Cell", "RefCell",
  "Mutex", "RwLock", "Cow", "HashMap", "HashSet", "BTreeMap", "BTreeSet",
  "VecDeque", "BinaryHeap", "LinkedList", "Range", "RangeInclusive", "Duration",
  "Instant", "PathBuf", "Path", "OsString", "OsStr", "Weak", "Pin", "Ordering",
  "PhantomData", "NonZero", "NonZeroU8", "NonZeroU16", "NonZeroU32", "NonZeroU64",
  "NonZeroUsize",
]);

/** Is this definition inside the Rust toolchain's own shipped source tree?
 *
 *  The companion to `STD_TYPE_NAMES` and deliberately not the same mechanism.
 *  That set guards the RECURSIVE HOP: it stops the walk descending into a
 *  container type named as a field. This guards the ROOT: whether a candidate
 *  gets a data shape and a member list rendered for it at all. `Path` is in the
 *  set above and still arrived at `load_api_keys` with a private field
 *  (`inner: OsStr`) and 24 method signatures including `from_u8_slice`,
 *  `as_u8_slice` and `from_inner_mut`, under a header reading "use these exact
 *  names, do not invent". A name set could not have caught that, because the
 *  root was never a field.
 *
 *  PROVENANCE, not names, on purpose. A blocklist has to be maintained against
 *  a standard library that grows, and it cannot distinguish a project's own
 *  `Path` from std's. The sysroot's source component lives under
 *  `<sysroot>/lib/rustlib/src/`, so everything below that segment is toolchain
 *  source by construction: rustup writes
 *  `~/.rustup/toolchains/<tc>/lib/rustlib/src/rust/library/std/src/path.rs`,
 *  and a distro-packaged toolchain writes the same tail under its own prefix.
 *  Matching the segment rather than the crate names means `std`, `core`,
 *  `alloc`, `proc_macro` and anything else the component ships are all covered
 *  without listing one of them.
 *
 *  Scoped to the sysroot and NOT widened to the cargo registry. A registry
 *  crate's API is a thing the model can genuinely be wrong about and its
 *  version is the project's choice, which is what the worked-example leg is
 *  for. The standard library is the one dependency every model has read.
 *
 *  Takes the URI as the resolver reports it, so a Windows path with backslashes
 *  and a percent-encoded `file://` URI both match.
 *
 *  The segment tested is `/lib/rustlib/src/rust/`, not the shorter
 *  `/lib/rustlib/src/`. The shorter one matches a workspace whose own crate is
 *  named `lib` (`/work/lib/rustlib/src/…`), and the two failure directions are
 *  not symmetric: refusing a stdlib type by mistake costs the prompt nothing it
 *  had before, while refusing a PROJECT type by mistake starves the model of the
 *  one thing it cannot know. So the test is the more specific one, and a layout
 *  it does not recognise degrades to today's behaviour rather than to silence.
 *  `rust/` is the directory the rust-src component unpacks into under both
 *  rustup and a distro-packaged toolchain. */
export function isRustSysrootDef(defUri: string): boolean {
  // TOTAL over any string a resolver can hand back. `decodeURIComponent` throws
  // URIError on a lone `%`, and this predicate is called from `resolvePrefill`'s
  // render loop OUTSIDE any try, so a throw there would take down the whole
  // prefill for one malformed URI. A percent-decode that fails means the raw form
  // is the best reading available, and the raw form still contains the segment
  // when the path is a real sysroot path.
  return normalizedDefPath(defUri).includes("/lib/rustlib/src/rust/");
}

/** Is this definition inside the cargo registry (or a git checkout cargo made)?
 *
 *  `isRustSysrootDef`'s sibling, same family, different external source. The
 *  segments are the ones cargo itself writes under CARGO_HOME
 *  (`~/.cargo/registry/src/<index>/<crate>-<ver>/…` and
 *  `~/.cargo/git/checkouts/…`); the `/.cargo/` prefix is what keeps a
 *  workspace crate NAMED `registry` (`/work/registry/src/lib.rs`) from
 *  matching, because the two failure directions are not symmetric - refusing
 *  an external by mistake costs the prompt nothing it had before this
 *  session, refusing a PROJECT def starves recovery of the one thing it
 *  exists to supply. A custom CARGO_HOME not ending in `.cargo` evades the
 *  test and degrades to pre-gate behaviour, never to silence. */
export function isCargoRegistryDef(defUri: string): boolean {
  const p = normalizedDefPath(defUri);
  return p.includes("/.cargo/registry/src/") || p.includes("/.cargo/git/checkouts/");
}

function normalizedDefPath(defUri: string): string {
  let normalized: string;
  try {
    normalized = decodeURIComponent(defUri);
  } catch {
    normalized = defUri;
  }
  return normalized.replace(/\\/g, "/");
}

// Split a struct body on top-level commas only, so a field type's own commas
// (`HashMap<u32, Vec<u64>>`) do not split it. Tracks the four bracket pairs a
// rust type can nest.
function splitTopLevelCommas(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "<" || c === "(" || c === "[" || c === "{") {
      depth++;
    } else if (c === ">" && (s[i - 1] === "-" || s[i - 1] === "=")) {
      // `->` and `=>` close nothing. Without this, the return arrow in a
      // rendered method signature (`fn get(&self, k: &str) -> Option<V>;`)
      // drives depth negative and a later param-list comma splits at "depth
      // 0" - the phantom-field defect off recovered trait surfaces, and the
      // same miscount `Box<dyn Fn(u8) -> u16>` fed struct fields all along.
    } else if (c === ">" || c === ")" || c === "]" || c === "}") {
      depth--;
    } else if (c === "," && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** Parse a struct hover signature into its named fields, each as
 *  { name, typeName } with the type AS WRITTEN. Reads the `{...}` body, splits
 *  top-level fields, and takes `[pub] name: Type` per field. An enum, a tuple
 *  struct, or a bodyless signature yields [] — the walk then has no field edges,
 *  the honest degrade. Exported for the fidelity oracle's shape check. */
export function parseStructHoverFields(signature: string | undefined): Array<{ name: string; typeName: string }> {
  if (!signature) {
    return [];
  }
  const open = signature.indexOf("{");
  const close = signature.lastIndexOf("}");
  if (open < 0 || close < 0 || close <= open) {
    return [];
  }
  const body = signature.slice(open + 1, close);
  const fields: Array<{ name: string; typeName: string }> = [];
  for (const part of splitTopLevelCommas(body)) {
    const t = part.trim();
    if (t.length === 0) {
      continue;
    }
    const m = /^(?:pub\s*(?:\([^)]*\))?\s+)?([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(t);
    if (m) {
      fields.push({ name: m[1], typeName: m[2].trim() });
    }
  }
  return fields;
}

/** A Rust enum's variant payloads, each as { name: variantName, typeName: the
 *  payload text AS WRITTEN }. `Paid(Receipt)` yields one entry, and so does
 *  `Refunded { amount: Money }` - the caller runs `candidateTypesOf` over the
 *  text, which lifts every PascalCase name out of either shape, so this parser
 *  does not need to know a tuple variant from a struct one.
 *
 *  Why this is not `parseStructHoverFields` widened: that parser answers "what
 *  are this type's FIELDS", a question an enum has no answer to, and its result
 *  feeds twenty consumers that would all start seeing enums differently. This
 *  answers a different question for one consumer, the walk's edge list.
 *
 *  A payload-less variant (`Unpaid`) yields nothing. A non-enum signature yields
 *  nothing, so a struct is untouched by construction rather than by a guard at
 *  the call site. */
export function parseEnumVariantPayloads(signature: string | undefined): Array<{ name: string; typeName: string }> {
  if (!signature || !/\benum\s+[A-Za-z_]/.test(signature)) {
    return [];
  }
  const open = signature.indexOf("{");
  const close = signature.lastIndexOf("}");
  if (open < 0 || close < 0 || close <= open) {
    return [];
  }
  const out: Array<{ name: string; typeName: string }> = [];
  for (const part of splitTopLevelCommas(signature.slice(open + 1, close))) {
    const t = part.trim();
    if (t.length === 0) {
      continue;
    }
    // `Name(payload)` or `Name { payload }`. A discriminant (`Unpaid = 3`) and a
    // bare variant both fall through with no payload to carry.
    const m = /^([A-Za-z_]\w*)\s*(?:\(([\s\S]*)\)|\{([\s\S]*)\})\s*$/.exec(t);
    if (!m) {
      continue;
    }
    const payload = (m[2] ?? m[3] ?? "").trim();
    if (payload.length > 0) {
      out.push({ name: m[1], typeName: payload });
    }
  }
  return out;
}

// The distinct PascalCase struct/enum type names named in ONE field's type, in
// first-seen order, minus std containers/wrappers (per-language via `std`).
// `Vec<LineItem>` yields `LineItem`; `Customer` yields `Customer`;
// `String`/`u32` yield nothing.
function candidateTypesOf(typeName: string, std: Set<string> = STD_TYPE_NAMES): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of typeName.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
    const name = m[1];
    if (seen.has(name) || std.has(name)) {
      continue;
    }
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * Per-language parsing/rendering hooks for the ONE resolver.
 * Language-specific pieces only - hover-field parsing, the recursive-hop field
 * anchor, def rendering, the std stop-set - never a second resolver or a
 * language branch inside the walk. Absent hooks mean the Rust defaults, byte-
 * identical to the pre-hook behavior; the frozen Rust suites hang on that.
 */
export interface CrossFileShapeHooks {
  /** A type's named fields, with the type AS WRITTEN, in declaration order.
   *
   *  WIDENED from `parseHoverFields(signature)`. The old shape could only see
   *  the def-site HOVER, which is the right source for Rust, TypeScript and Go
   *  and is useless for the other two: a Roslyn class hover is the class head
   *  and nothing else, and a pyright class hover is `(class) Foo`. Both of those
   *  languages DO have their fields — structured, on `members`, which the walk
   *  has already resolved by the time it asks this question — so the hole was
   *  the SHAPE OF THE SEAM rather than a missing parser.
   *
   *  Three sources, and a language takes whichever one actually carries the
   *  answer: the hover (Rust, TypeScript, Go), the resolved MEMBERS (C#, and
   *  Python once its hover fan-out lands), and the declaring file's own LINES
   *  for anything neither can express.
   *
   *  Four of the five implementations ignore everything but `signature`. */
  parseFields: (
    signature: string | undefined,
    members: readonly CompletionMember[],
    defLines: readonly string[],
  ) => Array<{ name: string; typeName: string }>;
  /** The line range of the type's own declaration BODY, which the field anchor
   *  searches. Rust default: brace matching from the def cursor.
   *
   *  A hook because Python has no braces, and the brace default answers undefined
   *  for every Python class, which skips the anchor entirely and drops every
   *  candidate. The leg then looks alive from every other angle - fields parsed,
   *  candidates named - and reaches nothing. Absent: brace matching, unchanged. */
  bodyLineRange?: (defText: string, cursor: SourceCursor) => { open: number; close: number } | undefined;
  /** Anchor a field's own type token inside the def body for the recursive hop
   *  (Rust default: the line-anchored fieldTypeCursor). */
  fieldTypeCursor: (
    lines: string[],
    range: { open: number; close: number },
    fieldName: string,
    candType: string,
  ) => { line: number; character: number } | undefined;
  /** Render one derived type's def text (Rust default: renderDerivedDef). */
  renderDef: (t: DerivedType) => string;
  /** Library/container names never walked into (Rust default: STD_TYPE_NAMES). */
  stdTypeNames: Set<string>;
  /** Refuse a def-site hover that is language-service chrome, not a type
   *  definition (a TS type parameter hovers as `(type parameter) T in type
   *  Order<T>`); the walk then records the name as a stop edge instead of
   *  emitting the chrome as a def. Absent (Rust): no hover is ever refused. */
  refuseHover?: (signature: string) => boolean;
  /** Skip a field-type candidate name before the recursive hop (TS: a bare
   *  single-letter generic - `T[]` must never queue `T`). `fieldType` is the
   *  owning field's type AS WRITTEN, which is the only place a package
   *  qualifier survives: `candidateTypesOf` strips it, so `*testing.T` and
   *  `[]T` both arrive as `T` and only Go's rule needs to tell them apart.
   *  Absent (Rust): every candidate queues, unchanged. */
  skipCandidate?: (name: string, fieldType?: string) => boolean;
  /** OPT-IN SIGNATURE-edge source (C#): given a resolved type's rendered member
   *  SIGNATURES (the `methods` string[]), the distinct user types named in their
   *  return/param/property positions to recurse into — the collaborator graph a
   *  C# hover cannot express as field edges. This is a DIFFERENT traversal than
   *  the default FIELD-edge walk, added ALONGSIDE it. Absent (Rust/TS/Python):
   *  no signature edges — field edges only, byte-identical to the pre-hook walk.
   *  Anchoring uses the extractor's OPTIONAL resolveTypeCursorByName (the
   *  capability-gated cross-project by-name resolver); when EITHER this hook or
   *  that capability is absent, the walk stays field-only. */
  signatureRefTypes?: (methods: string[]) => string[];
  /** The rendered line for ONE member of a type that rendered no signatures at
   *  all, or undefined when this member is not one the hook speaks for. Exists
   *  for enums, whose variants arrive as bare names: the name IS the surface, so
   *  a language that can recognise its own enum hover spells the variant rather
   *  than letting the whole type go dark. Absent (Rust, whose hover already
   *  carries the variants in the def text): unchanged.
   *
   *  `defLines` is the declaring file's own source, the same text `rewriteMembers`
   *  gets — C# never needs it (Roslyn's hover already says `enum Atlas.LodBand`),
   *  Python does: pyright's class hover and its documentSymbol kind both turned
   *  out not to say "enum" (see pyExtraction.ts's pyEnumBaseDecl), so Python reads
   *  the `class LodBand(IntEnum):` line instead. */
  enumMemberLine?: (
    member: CompletionMember,
    typeName: string,
    typeSignature: string | undefined,
    defLines: readonly string[],
  ) => string | undefined;
  /** Rewrite the resolved members before they are rendered, given the type's own
   *  hover and the lines of the file it is declared in. Exists for one fact the
   *  transport does not carry: which members are STATIC, and therefore have to
   *  be spelled through their type to be callable at all. Absent (Rust, TS,
   *  Python): members render exactly as they resolved. */
  rewriteMembers?: (
    members: readonly CompletionMember[],
    typeSignature: string | undefined,
    defLines: readonly string[],
  ) => CompletionMember[];
}

/** The TS hooks: quickinfo-object-type field parsing, mid-line field anchoring,
 *  `interface X { ... }` def synthesis, lib.d.ts stop names. */
export const tsShapeHooks: CrossFileShapeHooks = {
  parseFields: parseTsHoverFields,
  fieldTypeCursor: tsFieldTypeCursor,
  renderDef: tsRenderDerivedDef,
  stdTypeNames: TS_STD_TYPE_NAMES,
  // tsserver quickinfo for a type parameter is chrome, not TS syntax; emitting
  // it as a def pollutes the injected block.
  refuseHover: (signature) => signature.startsWith("(type parameter)"),
  skipCandidate: (name) => /^[A-Z]$/.test(name),
};

/** The C# hooks. A Roslyn class hover is `class Live.Widget` and nothing else —
 *  no field body — so for as long as the field seam could only see a HOVER, C#
 *  answered `[]` and that was correct behaviour for its input rather than a bug.
 *
 *  The fields were never missing. They arrive structured on `membersOfType`,
 *  written Name : Type with a `declLine` and a `selectionRange` on the name
 *  token, and they have shipped as member lines all along. What blocked the edge
 *  was the SHAPE OF THE SEAM, since widened: `parseFields` now sees the
 *  resolved members, so C# reads the type off each field member's own
 *  signature.
 *
 *  This buys C# a RENDER and a bound, not new REACH — `signatureRefTypes` below
 *  already mines those same rendered strings for type names and already reaches
 *  a collaborator. Said plainly here because the goal asks for it to be said
 *  plainly. */
export const csShapeHooks: CrossFileShapeHooks = {
  parseFields: (_signature, members) => csFieldsFromMembers(members),
  fieldTypeCursor: csFieldTypeCursor,
  // The hover head plus a body synthesised from the derived fields. It used to
  // be the head alone, which is all a Roslyn hover carries, and that is why C#
  // derived its fields and then had nothing to print them in.
  renderDef: csRenderDerivedDef,
  stdTypeNames: CS_STD_TYPE_NAMES,
  // C# has no field body to walk, so its collaborator graph is projected through
  // member SIGNATURES instead: the types named in return/param/property positions,
  // anchored cross-project via the extractor's resolveTypeCursorByName. Only C#
  // sets this hook, so only C# gets signature-edge recursion.
  signatureRefTypes: csSignatureRefTypes,
  // Roslyn hovers an enum as `enum Atlas.LodBand` and returns its variants as
  // signature-less fields. Type.Variant is what the model has to type, and it
  // is exactly the shape the diagnostic-keyed leg already renders for the same
  // enum, so the two surfaces read alike wherever both can fire.
  enumMemberLine: (member, typeName, typeSignature) =>
    /^enum\b/.test((typeSignature ?? "").trim()) && member.signature === undefined
      ? `${typeName}.${member.name}`
      : undefined,
  // A static is not callable by its bare name, and Roslyn's documentSymbol does
  // not say which members are static. The modifier is on the declaration line,
  // which the visibility pass already reads out of the same def text.
  rewriteMembers: csQualifyStatics,
};

/** The Python std/typing type names never walked into: builtins (lowercase ones
 *  never match the PascalCase scan, but the capitalized `typing` aliases and
 *  container generics do) plus the common `typing` surface. The Python sibling of
 *  CS_STD_TYPE_NAMES / TS_STD_TYPE_NAMES. */
export const PY_STD_TYPE_NAMES = new Set([
  "None", "True", "False", "Any", "Optional", "Union", "List", "Dict", "Set",
  "Tuple", "FrozenSet", "Type", "Callable", "Sequence", "Iterable", "Iterator",
  "Mapping", "MutableMapping", "Generator", "Awaitable", "Coroutine", "AsyncIterator",
  "AsyncIterable", "Literal", "Final", "ClassVar", "Annotated", "TypeVar", "Generic",
  "Protocol", "NamedTuple", "TypedDict", "Self", "Never", "NoReturn", "Object",
  // pyright's placeholder for a type it could not infer. It appears inside real
  // hovers on this box (`DiGraph[Unknown, dict[str, Any], dict[str, Any]]`) and
  // it is not a type: without this it queues a definition round trip per
  // partially-inferred generic and then lands on the drop list, which is the
  // same waste `GO_STD_TYPE_NAMES` was wired to stop in v49.
  "Unknown",
]);

/** The Python hooks: a pyright class hover is `class Foo` with no field body, so
 *  parseHoverFields yields [] and the walk never recurses on fields — the Python
 *  surface is SIGNATURES-ONLY, its methods resolved through documentSymbol /
 *  completeMembers, exactly like C#. The Rust struct-field parser would misread a
 *  pyright hover, so Python gets its own empty field parser rather than falling to
 *  the Rust default. */
export const pyShapeHooks: CrossFileShapeHooks = {
  // THE FIELD LEG IS LIT. It answered `[]` for as long as the seam could only
  // see a hover, and that was correct for its input: a pyright class hover is
  // `(class) Foo`. The fields were never missing, they arrive on
  // `membersOfType` with their types bought by the transport's hover fan-out,
  // and the widened seam is what reads them.
  parseFields: (_signature, members) => pyFieldsFromMembers(members),
  fieldTypeCursor: pyFieldTypeCursor,
  bodyLineRange: pyClassBodyLineRange,
  renderDef: pyRenderDerivedDef,
  stdTypeNames: PY_STD_TYPE_NAMES,
  // An Enum's variants resolve with no signature, same hole C# fills with
  // `enumMemberLine` — but pyright's hover never names the base class
  // (`(class) LodBand`, plain class or Enum subclass alike) and its
  // documentSymbol kind for a member turned out to be an ALL_CAPS naming
  // heuristic, not an Enum signal (pyExtraction.ts's pyEnumBaseDecl doc
  // comment has the live evidence). Only the declaration source says the
  // truth, so this reads `defLines` for `class LodBand(IntEnum):` and renders
  // every no-signature member as Type.Variant when it finds one — otherwise
  // undefined, same as an ordinary field staying dark.
  // NOT keyed on `member.signature === undefined`, and that is the correction.
  // It used to be, and the product's Python transport fills a signature on every
  // member through its hover backfill, so the condition was false for every
  // variant of every real enum and this hook never fired outside a test. The
  // DECLARATION is the signal and always was: pyright's hover never names the
  // base class (`(class) LodBand`, plain class and Enum subclass alike) and its
  // documentSymbol kind for a member turned out to be an ALL_CAPS naming
  // heuristic rather than an Enum signal (pyExtraction.ts's pyEnumBaseDecl doc
  // comment carries the live evidence). So this reads `class LodBand(IntEnum):`
  // out of the declaring source and spells every member of a type that has one.
  //
  // A VARIANT, not every member. An Enum subclass may declare ordinary methods
  // (`class LodBand(IntEnum): def describe(self) -> str`), and LodBand.describe
  // is not how a caller reaches one of those - it is called on a value. So the
  // spelling applies to the enum's DATA members and the callables keep their own
  // signatures, which is the same split the old signature-absence proxy used to
  // get right by accident on a transport that signed neither.
  enumMemberLine: (member, typeName, _typeSignature, defLines) =>
    member.kind !== "method" && member.kind !== "function" && pyEnumBaseDecl(defLines, typeName)
      ? `${typeName}.${member.name}`
      : undefined,
};

/** The Go hooks. ONE thing differs from the Rust defaults this language used to
 *  run on: the def RENDERER. A gopls hover is the declaration plus the source's
 *  own doc comments plus gopls's `// size=728 (0x2d8), class=768 (0x300)` layout
 *  chrome, and the product was emitting all of it. Measured live on the v23
 *  corpus: `cobra.Command` hovers at 8363 bytes and elides to 1944, `gin.Engine`
 *  4255 to 811. Nothing in a prompt reads a byte offset.
 *
 *  THE FIELD LEG IS NOW LIT, and the two functions that light it are Go's own.
 *  It ran the Rust defaults, byte for byte, and derived nothing: Go's hover
 *  writes Name Type where the Rust parser wants name: Type, so `fields` came
 *  back empty, the walk had no edges to follow, and Go emitted ONE TYPE,
 *  ALWAYS — dark, not wrong. `parseGoHoverFields`
 *  reads the declaration out of the RIGHT fence (gopls emits several, and one of
 *  the others is a synthesised promoted-field table shaped almost exactly like a
 *  struct body), and `goFieldTypeCursor` anchors the hop on a field line that
 *  has no colon for the Rust anchor to find. Both are measured against the
 *  captured pgx hovers rather than written from the language spec.
 *
 *  `skipCandidate` is the qualifier-aware rule the warning inside
 *  resolveCrossFileShape demands, and THIS is the change that reaches it: the Go
 *  standard library declares 186 single-letter structs (testing.T,
 *  testing.B, testing.F, testing.M), and the single-letter default would
 *  drop every one of them now that a Go field parser exists. It was written for
 *  a door that had not opened yet. The door is open. */
export const goShapeHooks: CrossFileShapeHooks = {
  parseFields: parseGoHoverFields,
  fieldTypeCursor: goFieldTypeCursor,
  renderDef: (t) =>
    // A hover-less type names itself and claims nothing about its shape. The
    // Rust default synthesizes `struct X { }` here, which for Go would be an
    // invented declaration in another language's syntax.
    t.signature.length > 0 ? goElideDef(t.signature).text : `type ${t.name}`,
  // GO'S OWN STOP SET. It used to be Rust's, until the field leg lit and a
  // blind oracle measured what that cost. STD_TYPE_NAMES is Vec, Box, Option,
  // Rc, Arc, Cow, PathBuf — 37 names, not one of them Go. `sync.Mutex` was
  // skipped only because Rust happens to declare a Mutex too; `context.Context`
  // and `time.Time` each bought a full definition() round trip and then landed
  // on the drop list. Harmless while the field leg was dark and pure wasted
  // latency the moment it was not, on the two type names that appear in more Go
  // structs than any others.
  stdTypeNames: GO_STD_TYPE_NAMES,
  skipCandidate: (name, fieldType) => {
    if (!/^[A-Z]$/.test(name)) {
      return false;
    }
    // `candidateTypesOf` has already stripped the package qualifier, so the
    // bare name cannot tell `*testing.T` from `[]T`. The field type AS WRITTEN
    // can: an occurrence that is not preceded by a `.` is a type parameter.
    return fieldType === undefined || new RegExp(`(^|[^.\\w])${name}\\b`).test(fieldType);
  },
};

/** The hook registry consumers dispatch on: TS-family ids get the TS hooks,
 *  csharp the C# hooks, python the Python hooks, go the Go hooks, everything
 *  else the Rust defaults (undefined). */
export function shapeHooksFor(languageId: string): CrossFileShapeHooks | undefined {
  if (TS_LANGUAGE_IDS.has(languageId)) {
    return tsShapeHooks;
  }
  if (languageId === "csharp") {
    return csShapeHooks;
  }
  if (languageId === "python") {
    return pyShapeHooks;
  }
  if (languageId === "go") {
    return goShapeHooks;
  }
  return undefined;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The [openLine, closeLine] line span of the brace body of the struct whose name
// sits at `cursor` in `text`. Scans forward from the cursor for the first `{`
// (bailing on a `;` first — a unit/tuple struct has no brace body) then matches
// the closing `}` by brace depth. undefined when there is no brace body.
function structBodyLineRange(
  text: string,
  cursor: SourceCursor,
): { open: number; close: number } | undefined {
  const lines = text.split("\n");
  let openLine = -1;
  let openCh = -1;
  for (let i = cursor.line; i < lines.length && openLine < 0; i++) {
    const from = i === cursor.line ? cursor.character : 0;
    const brace = lines[i].indexOf("{", from);
    const semi = lines[i].indexOf(";", from);
    if (semi >= 0 && (brace < 0 || semi < brace)) {
      return undefined; // `struct Foo;` / `struct Foo(...);` — no brace body
    }
    if (brace >= 0) {
      openLine = i;
      openCh = brace;
    }
  }
  if (openLine < 0) {
    return undefined;
  }
  let depth = 0;
  for (let i = openLine; i < lines.length; i++) {
    const line = lines[i];
    for (let j = i === openLine ? openCh : 0; j < line.length; j++) {
      if (line[j] === "{") {
        depth++;
      } else if (line[j] === "}") {
        depth--;
        if (depth === 0) {
          return { open: openLine, close: i };
        }
      }
    }
  }
  return undefined;
}

/** A source cursor on the candidate type token WITHIN the parent struct's own
 *  declaration of field `fieldName`. Finds the field-binding line inside the
 *  struct body (`^ [pub] fieldName :`), then the candidate token after the colon.
 *  Anchoring at the field's OWN type token (not a bare-name search of the file)
 *  is what makes definition() resolve the field's ACTUAL type in the parent's
 *  scope, so a same-named shadowing type is never walked into. undefined when the
 *  field or the token is not locatable on its declaration line (a stop edge). */
function fieldTypeCursor(
  lines: string[],
  range: { open: number; close: number },
  fieldName: string,
  candType: string,
): { line: number; character: number } | undefined {
  const fieldRe = new RegExp(`^\\s*(?:pub\\s*(?:\\([^)]*\\))?\\s+)?${escapeRe(fieldName)}\\s*:`);
  const candRe = new RegExp(`\\b${escapeRe(candType)}\\b`);
  for (let i = range.open; i <= range.close; i++) {
    const line = lines[i];
    const fm = fieldRe.exec(line);
    if (!fm) {
      continue;
    }
    const colon = line.indexOf(":", fm[0].length - 1);
    const searchFrom = colon >= 0 ? colon + 1 : fm[0].length;
    const cm = candRe.exec(line.slice(searchFrom));
    if (cm) {
      return { line: i, character: searchFrom + cm.index };
    }
    return undefined; // field found but candidate not on its line — stop edge
  }
  return undefined;
}

// A VARIANT's payload type token, in the enum's own body. The field anchor
// cannot do this job: it matches `name :` and a variant writes `Paid(Receipt),`
// or `Refunded { amount: Money },`, neither of which has a colon after the name.
// So the payload edge gets its own anchor or it never leaves `dropped`, and a
// parse with no anchor is not a fix.
//
// Same contract as `fieldTypeCursor` otherwise: the variant's line is found by
// its own name, the candidate is looked for AFTER the name, and the search stops
// where the variant's own payload closes rather than widening - a payload spelled
// under the NEXT variant is not this one's.
//
// THE SPAN, NOT THE LINE. rustfmt breaks a variant across lines whenever it does
// not fit (`struct_variant_width`, default 35 - so a struct variant carrying two
// fields is normally multi-line), and this anchor reads the RAW definition source
// where `parseEnumVariantPayloads` reads the recovered signature, which is folded
// to one line per variant. Anchoring on the declaration line alone therefore
// dropped every wide payload: parsed, never anchored, which the contract's own
// standard calls not a fix.
function variantPayloadCursor(
  lines: string[],
  range: { open: number; close: number },
  variantName: string,
  candType: string,
): { line: number; character: number } | undefined {
  const variantRe = new RegExp(`^\\s*${escapeRe(variantName)}\\s*([({])`);
  const candRe = new RegExp(`\\b${escapeRe(candType)}\\b`);
  for (let i = range.open; i <= range.close; i++) {
    const vm = variantRe.exec(lines[i]);
    if (!vm) {
      continue;
    }
    const openCh = vm[1];
    const closeCh = openCh === "(" ? ")" : "}";
    let depth = 1; // the delimiter `variantRe` just matched
    for (let j = i; j <= range.close; j++) {
      const line = lines[j];
      const from = j === i ? vm[0].length : 0;
      // Where this variant's payload ENDS on this line, if it does.
      let end = line.length;
      for (let k = from; k < line.length; k++) {
        if (line[k] === openCh) {
          depth++;
        } else if (line[k] === closeCh) {
          depth--;
          if (depth === 0) {
            end = k;
            break;
          }
        }
      }
      const cm = candRe.exec(line.slice(from, end));
      if (cm) {
        return { line: j, character: from + cm.index };
      }
      if (depth === 0) {
        return undefined; // the variant closed without its payload type — stop edge
      }
    }
    return undefined; // unbalanced source: stop edge, never a wider search
  }
  return undefined;
}

// The identifier word covering `cursor` in `text` — the type name the caller
// clicked. undefined when the cursor sits off any word.
function identifierAt(text: string, cursor: SourceCursor): string | undefined {
  const line = text.split("\n")[cursor.line] ?? "";
  const isWord = (c: string) => /[\p{L}\p{Nd}_]/u.test(c);
  let s = Math.min(cursor.character, line.length);
  let e = s;
  while (s > 0 && isWord(line[s - 1])) {
    s--;
  }
  while (e < line.length && isWord(line[e])) {
    e++;
  }
  const word = line.slice(s, e);
  return word.length > 0 ? word : undefined;
}

// Rendered inherent-method signatures from a member list, one per entry: reuses
// the fn-gen/FIM payload filter (drops fields — no signature — and universal
// blanket-trait noise). [] when there are no renderable methods.
//
// The construction member is dropped here and not upstream. This list is
// rendered under a header naming these as the exact names to type, where
// `constructor Order(...)` invites `o.constructor(...)` — Object.prototype, not
// the class. `keepConstruction` inverts that at a construction target, where the
// member carrying the type's arity is the whole point of the block; the member
// set itself keeps it either way.
function renderMethods(members: CompletionMember[], typeName: string, keepConstruction = false): string[] {
  const kept = keepConstruction ? members : members.filter((m) => !isConstructionMember(m.name, typeName));
  const joined = renderMemberSignatures(kept);
  return joined.length > 0 ? joined.split("\n").filter((l) => l.length > 0) : [];
}

/** Keep this member on the CONSTRUCTION surface (case B)? Asked of the member,
 *  never of its rendered text, because the two answers differ: a field whose
 *  type is a function renders `on_tick: fn(u64) -> bool` precisely so nothing
 *  reads it as a call, and a filter that classifies by the presence of parens
 *  or an arrow deletes it from the one surface that must list every field a
 *  constructor fills.
 *
 *  Three keeps and a drop. Data is kept because data is what a constructor
 *  fills. The language's own construction member is kept because it IS the
 *  constructor, which also overrides the member-site noise rules that would
 *  strip it (`__init__` is noise at a completion site and the headline here).
 *  A callable is kept when it can produce the type. Everything else goes. */
export function keepAtConstructionTarget(
  member: CompletionMember,
  typeName: string,
  style: ReturnStyle,
): boolean {
  if (member.kind !== "method" && member.kind !== "function") {
    return true;
  }
  if (isConstructionMember(member.name, typeName)) {
    return true;
  }
  return producesType(member.signature, typeName, style);
}

// The construction member's name, per language: TypeScript and JavaScript spell
// it `constructor`, Python `__init__`, C# the type's own name. The last one
// cannot collide with an ordinary member, because C# forbids a member sharing
// its enclosing type's name (CS0542).
export function isConstructionMember(name: string, typeName: string): boolean {
  return name === "constructor" || name === "__init__" || name === typeName;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function safe<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch {
    return undefined;
  }
}

// Hover at a freshly resolved def can lag a didOpen; poll briefly so a real
// struct is not read as an unresolved miss. undefined only after the buffer
// stays unresolved past the window (a genuine non-struct / unresolved edge).
//
// BOUNDED BY THE GESTURE'S HOVER ALLOWANCE. 12 x 50ms is 600ms per TYPE, which
// is five times the member loop below, and it was charged per type with no
// ceiling anywhere above it: a gesture resolving 8 candidates could spend 4.8s
// here. One type's patience is unchanged - the first type to need the full
// 600ms still gets it - and the gesture cannot spend it more than once.
async function hoverWithSettle(
  extractor: SurfaceExtractor,
  cursor: SourceCursor,
  allowance: SettleAllowance,
): Promise<{ signature: string } | undefined> {
  for (let i = 0; i < 12; i++) {
    const hover = await safe(extractor.hoverSurface(cursor));
    if (hover) {
      return hover;
    }
    if (allowance.hoverMs < HOVER_SETTLE_STEP_MS) {
      break;
    }
    allowance.hoverMs -= HOVER_SETTLE_STEP_MS;
    await delay(HOVER_SETTLE_STEP_MS);
  }
  return undefined;
}

// The two settle steps, and the allowance each gets for a whole GESTURE.
//
// Both allowances are ONE TYPE'S WORTH of what the loop below them used to spend
// per type: 3 x 40ms for the member re-poll, 12 x 50ms for the hover poll. So the
// slowest single type is exactly as patient as it was, and a fat graph cannot
// multiply that patience by its own size.
const SETTLE_STEP_MS = 40;
const SETTLE_ALLOWANCE_MS = 120;
const HOVER_SETTLE_STEP_MS = 50;
const HOVER_SETTLE_ALLOWANCE_MS = 600;

/** The sleep a whole gesture may spend waiting for a server to settle, split by
 *  which loop spends it. Threaded in by the caller so every walk in one prompt
 *  shares it: `resolvePrefill` drives up to `resolveCap` walks (8 shipped, 32 at
 *  the frontier stop), and an allowance minted per walk would multiply by that
 *  count. Omitted, each walk mints its own, which is the single-walk case and
 *  the headless probe's. */
export interface SettleAllowance {
  memberMs: number;
  hoverMs: number;
}

export const freshSettleAllowance = (): SettleAllowance => ({
  memberMs: SETTLE_ALLOWANCE_MS,
  hoverMs: HOVER_SETTLE_ALLOWANCE_MS,
});

// membersOfType right after a cold-file didOpen can return [] before RA has the
// documentSymbol ready (the cold-file race). When the type
// itself resolved (hover succeeded), retry briefly; an empty result after the
// window is the honest "no file-local members" (e.g. a field-only struct).
//
// THE LOOP IS BOUNDED, NOT TUNED AND NOT DELETED, because measured on real
// corpora it was almost all cost and almost no recovery:
//
//   Go   (v42-corpus/pgx, gopls)   3879ms of a 5043ms run was this loop. 77%.
//   C#   (Contoso dotnet, Roslyn)  1269ms of a 1463ms run. 87%.
//
// Three Go rows landed within 8ms of each other at ~1025ms, which is not a graph
// cost. It is 8 stuck cursors x 3 re-polls x 40ms. Every re-polled cursor's
// answer sequence was recorded across five languages: Go 32 re-polled cursors,
// C# 9, Rust 0, Python 0, TypeScript 0. 41 cursors, zero recovered a renderable
// member, every one answering identically all four times.
//
// THAT ZERO IS A FACT ABOUT THE PROBE, AND THE LOOP IS KEPT ON THE EVIDENCE THAT
// REPLACED IT. The probe behind those numbers pre-opened every file and slept
// 250ms per open before the clock started, so the one case this loop exists for -
// a just-opened definition file the server has not read - could never occur in
// it. A cold probe was built (roadmap item 45, ratified 2026-08-16) and it
// produces the case: across five Python runs, **17 re-polled cursors and 2
// recovered**, both going 0/5 signed to 5/5 one 40ms step later. On the runs
// where the race did not fire, the row rendered the same surface - so the
// re-poll bought back a member list that would otherwise have rendered empty.
//
// Rust's and TypeScript's zeros are NOT the same claim as Go's and C#'s. TS's
// extractor is an in-process LanguageService reading off disk with getProgram()
// primed at start, so a not-yet-read definition file cannot exist there at all.
// TypeScript belongs beside Rust here, not beside Python.
//
// THE BOUND IS THE GESTURE'S ALLOWANCE AND NOTHING ELSE. A no-progress stop was
// built first and then removed, and why is worth keeping: it ended the loop when
// a re-poll returned the same member count and the same signed count as the
// answer before it. That is precisely the v21 case at its MEASURED shape.
// docs/architecture/surface-injection.md, "The cold cross-file walk", records
// a cold `membersOfType` answering
// **11 members with 1 signed** in 52ms against a 50ms fan-out budget, warming to
// 7 rendered. The count is complete from the first answer, because documentSymbol
// is cheap; what is missing is SIGNATURES, and a server still cold 40ms later is
// cut by the same wall clock and answers 11/1 again. The stop would have fired
// one poll before the answer the loop exists to reach. Found by the phase 1
// adversarial review, which reproduced it against the pre-bound code: 3 calls and
// 10 rendered methods before, 2 calls and 0 after.
//
// The allowance carries the whole win anyway. Every after-side row at the ceiling
// (`ConnConfig` 122ms, `Config` 125ms, `ConnectError` 121ms, `FallbackConfig`
// 130ms) is bound by the allowance; the stop only moved rows that were already
// under it.
//
// NOT DELETED, and that is a decision against the raw number. The loop's case is
// real and written down, and the two blind-authored rows that hold it were
// written against a live spike measurement rather than a fixture built to match
// the code of the day. The corpora never produce the case, because a probe that
// pre-opens and settles every file cannot; "no server on this box did it today"
// is not "no server does it", and this project has already put a HIGH regression
// back by deleting a guard whose case a review called unreachable.
//
// KEPT ON COLD EVIDENCE, and the "zero recovered" number above no longer argues
// for deletion. A probe that opens one root per file, reserves its liveness
// cursor off the timed population and never pre-settles anything DOES produce
// the case. On pyright over the two private Python repos, five cold runs of the
// same eight rows re-polled 17 cursors and 2 of them recovered: one collaborator
// answered 5 members with 0 signatures, and one 40ms step later answered 5 of 5
// signed. The runs where the same cursor answered signed immediately rendered
// the identical surface, so the re-poll bought back a member list that would
// otherwise have rendered empty. The case is a race, it fires on some runs and
// not others, and that is exactly what a warm corpus cannot show.
//
// The re-poll only ever fires when nothing renders AND a re-poll could plausibly
// change that: the set is empty, OR an UNSIGNED callable member is pending its
// signature, OR the fan-out already SIGNED the constructor (proof it is landing
// answers). A set whose only members are unsigned NON-callables is a fully
// settled data struct (Rust's shape, and why Rust never enters this loop) and
// matches none of them.
async function membersWithSettle(
  extractor: SurfaceExtractor,
  cursor: SourceCursor,
  typeName: string,
  hadHover: boolean,
  allowance: SettleAllowance,
  signatureCap: number | undefined,
): Promise<CompletionMember[]> {
  // Undefined stays undefined rather than becoming a written-in default: the
  // transport decides what a missing cap means, and only one of them has one.
  const opts = signatureCap === undefined ? undefined : { signatureCap };
  const isCallable = (m: CompletionMember) => m.kind === "method" || m.kind === "function";
  const mayRepollHelp = (ms: CompletionMember[]) =>
    ms.length === 0 ||
    ms.some((m) => m.signature === undefined && isCallable(m) && !isConstructionMember(m.name, typeName)) ||
    ms.some((m) => m.signature !== undefined && isConstructionMember(m.name, typeName));
  let members = (await safe(extractor.membersOfType(cursor, undefined, opts))) ?? [];
  for (let i = 0; i < 3 && hadHover && renderMethods(members, typeName).length === 0 && mayRepollHelp(members); i++) {
    if (allowance.memberMs < SETTLE_STEP_MS) {
      break; // the gesture has spent its settle budget; this type takes what it has
    }
    allowance.memberMs -= SETTLE_STEP_MS;
    await delay(SETTLE_STEP_MS);
    members = (await safe(extractor.membersOfType(cursor, undefined, opts))) ?? [];
  }
  return members;
}

/** Resolve the cross-file/cross-crate shape reachable from the type reference at
 *  `rootSite`, walking field-type edges to `bound`. Uses `definition()` to cross
 *  file/crate boundaries, `hoverSurface` for fields, `membersOfType` for methods.
 *  Never throws: an unresolvable edge degrades to a stop (recorded in `dropped`),
 *  an empty result is the honest "nothing derivable". Terminates on cycles,
 *  self-reference, and diamonds via the emit-once `visited` set, bounded by
 *  D_MAX (depth) and N_MAX (total types). `hooks` swaps the language-specific
 *  parsing pieces (per CrossFileShapeHooks); absent means Rust, unchanged.
 *  A supplied `rootName` is cross-checked against `rootSite` and a disagreement
 *  is a miss; `constructionStyle` narrows the ROOT's members to the ones that
 *  can build it. Both are inert when omitted. */
export async function resolveCrossFileShape(
  extractor: SurfaceExtractor,
  rootSite: SourceCursor,
  bound: CrossFileBound,
  openFile: FileOpener,
  hooks?: CrossFileShapeHooks,
  // The root type's name, when the caller already knows it from something other
  // than the buffer — a symbol node's own name. Omitted, the name is read off the
  // identifier under `rootSite`, which is what a caller that only has a cursor
  // has to do. Supplied, it is cross-checked against `rootSite` (see below).
  rootName?: string,
  // The ROOT type is a construction target and its members are narrowed to the
  // ones that can build it, rendered in this language's return style. Absent (a
  // call target, and every non-receiver walk) means no narrowing at all. Never
  // applied past the root: a type reached by a field or signature edge is a
  // collaborator, not the thing being built.
  constructionStyle?: ReturnStyle,
  // Drop the members the target cannot legally call, by this language's own
  // signal, and only for the types whose scope the target is OUTSIDE of. OPT-IN,
  // and that is the scope boundary: this resolver also serves the FIM whole-block
  // injection, which this phase must not move a byte of. Absent means no
  // visibility pass ran and every member survives, unchanged.
  visibility?: VisibilityPass,
  // The sleep budget for the whole GESTURE, when the caller drives more than one
  // walk per prompt. `resolvePrefill` runs up to `resolveCap` of them (8 at the
  // install default, 32 at the frontier stop), so an allowance minted per walk
  // multiplies by that count and bounds nothing a developer can feel. Omitted:
  // a fresh allowance per walk, which is what a single-walk caller and the
  // headless probe want.
  settle?: SettleAllowance,
  // How many of a type's members may buy a hover to recover their signature.
  // OPT-IN, and the scope boundary is the same one `visibility` above draws:
  // this resolver serves the FIM whole-block injection as well as the pre-fill,
  // and FIM spends its latency against a keystroke deadline where the pre-fill
  // spends it against a gesture a developer is waiting on. Omitted means
  // `HOVER_SIGNATURE_CAP`, so FIM does not move; `resolvePrefill` passes
  // `PREFILL_HOVER_SIGNATURE_CAP`. See both constants for the measurement.
  signatureCap?: number,
): Promise<CrossFileShape> {
  const parseFields = hooks?.parseFields ?? parseStructHoverFields;
  const anchorFieldType = hooks?.fieldTypeCursor ?? fieldTypeCursor;
  const stdNames = hooks?.stdTypeNames ?? STD_TYPE_NAMES;
  const signatureRefTypes = hooks?.signatureRefTypes;
  // A single uppercase LETTER in a field's generic argument list is a type
  // parameter, never a concrete type, and the walk must not spend a definition
  // round trip on one. This was a TypeScript-only guard, set in `tsShapeHooks`;
  // Rust runs on these defaults with no hooks object at all, so it queued every
  // parameter it met. Measured live on `acme-db`: a private
  // `LruCache<K, V, S>` field put `K`, `V` and `S` into the walk, `K` resolved to
  // a bare line in the injected prompt, and `V` and `S` were reported as dropped
  // types. Six extractor calls per parameter, eighteen in that one walk, for
  // names that cannot resolve by construction.
  //
  // Single letter, and deliberately not "short": `Ok`, Vec, `T1` and `Kind`
  // are real names in these languages and the over-correction would cost far
  // more than the noise does. For RUST that trade is measured at zero: 621 files
  // of `acme-db` declare no single-letter struct, enum, trait or union, and
  // all 17 single-letter field positions in it are parameters.
  //
  // GO IS NOT SAFE UNDER THIS RULE: the Go standard library declares 186
  // single-letter structs, testing.T, testing.B, testing.F and
  // testing.M among them, and `candidateTypesOf` strips the package qualifier
  // so `*testing.T` arrives here as `T`. `goShapeHooks` therefore sets its own
  // qualifier-aware rule, reading the field type AS WRITTEN (see there). Go's
  // field leg is dark today - `parseStructHoverFields` wants Rust's `name: type`
  // and a gopls hover writes `name type` - so the rule guards a door rather than
  // a live path. docs/roadmap.md G2 carries the general case and the blast
  // radius: `candidateTypesOf` is shared by all five languages, so this is not a
  // Go-local tweak.
  const skipCandidate = hooks?.skipCandidate ?? ((name: string) => /^[A-Z]$/.test(name));
  const enumMemberLine = hooks?.enumMemberLine;
  const types = new Map<string, DerivedType>();
  const droppedSet = new Set<string>(); // reachable-but-not-emitted (cap OR stop edge)
  const visited = new Set<string>(); // names already emitted (emit-once, cycle/diamond stop)
  const queuedSig = new Set<string>(); // signature-edge names already queued (dedup the by-name LS anchor)

  const frontierSet = new Set<string>(); // named by a field at D_MAX, never asked about
  const narrowed: CompletionMember[] = []; // root members the construction narrowing removed
  const hidden: Array<{ type: string; member: CompletionMember }> = []; // members the visibility pass removed
  const macroGenerated: MacroGeneratedNote[] = []; // types the outline could not see, and what the path fallback found

  // A supplied root NAME and the root SITE are two answers to the same question:
  // the block is headed with the name, and its contents come from the site. Where
  // they disagree, one symbol's members ship under another's header — an anchor
  // landing on an attribute, on a base clause, on a receiver binding, or anywhere
  // else off the name token. So the name is trusted only where the identifier
  // under the anchor IS it. Line granularity is not enough: a base clause, an
  // `extends`, a base list and a trait name all sit on the declaration's own
  // line, and every measured server anchors at the name token. Disagreement is
  // the empty shape, the existing miss path.
  // The shape as it stands, with each optional half present iff the pass that
  // fills it was asked for - so "the walk ran and hid nothing" and "no visibility
  // pass ran at all" stay different answers at every exit.
  const shapeSoFar = (): CrossFileShape => {
    const shape: CrossFileShape = { types, dropped: [...droppedSet].filter((d) => !types.has(d)) };
    // Only names that are STILL unresolved at the end: a frontier type another
    // branch reached at a shallower depth was expanded, and reporting it as
    // unexpanded would be a lie the reader cannot check.
    const frontier = [...frontierSet].filter((n) => !types.has(n) && !droppedSet.has(n));
    if (frontier.length > 0) {
      shape.frontier = frontier;
    }
    if (constructionStyle) {
      shape.narrowed = narrowed;
    }
    if (visibility) {
      shape.hidden = hidden;
    }
    if (macroGenerated.length > 0) {
      shape.macroGenerated = macroGenerated;
    }
    return shape;
  };

  const rootText = await openFile(rootSite.uri);
  const under = rootText === undefined ? undefined : identifierAt(rootText, rootSite);
  const agrees = rootName === undefined || under === rootName;
  const root = agrees ? (rootName ?? under) : undefined;
  if (!root) {
    return shapeSoFar();
  }
  // NO single-letter guard at the ROOT, and that is a decision rather than an
  // omission. A root is HANDED to the walk, and the callers that hand one in
  // have information this function does not: `prioritizedTypes` resolves a
  // doc-named `T` against the file's OWN type definitions, so a one-character
  // root can be a real local type the human wrote. `blind-v7-prepare` freezes
  // exactly that ("doc-only local type T is anchored at its own def and gets
  // shape + methods"), and a guard here breaks it.
  //
  // The queue is different: a name reaches it out of a FIELD's generic argument
  // list, where a single letter is a type parameter and nothing else.
  //
  // The root hole is real: it belongs where `localTypeNames` is in scope, not
  // here. The scrap that scoped it did not survive its session, so this comment
  // is the record; docs/roadmap.md tracks the follow-on under S55-15, which asks
  // for `arityReceivers` dumped over a real diagnostic corpus before any
  // single-letter guard is added.

  // `viaAlias` marks an entry queued by the tier-2 alias chase. It carries two
  // rules the other edges do not: the target's def must pass the sysroot
  // provenance predicate (a std-target alias ships its one-line hover and the
  // chase is refused), and an alias reached THROUGH an alias is never chased
  // again - single hop, so a transitive alias chain stops honestly at tier 1.
  const queue: Array<{
    refSite: SourceCursor;
    depth: number;
    name: string;
    viaAlias?: boolean;
    // The type whose FIELD queued this entry, for `bound.B_MAX`. Absent on the
    // root, on a signature edge and on an alias chase: those three are not field
    // fan-out and the renderer's breadth cap does not speak for them.
    parent?: string;
  }> = [{ refSite: rootSite, depth: 0, name: root }];
  // parent name -> how many of its field children have EMITTED. See
  // `CrossFileBound.B_MAX` for why the count is on commits and not on pushes.
  const emittedChildren = new Map<string, number>();

  // ONE GESTURE, ONE SETTLE ALLOWANCE, spent in resolution order. The queue is
  // FIFO from the root, so the root and its nearest collaborators get first call
  // on it and a fat tail of stuck cursors cannot spend 40ms each. The caller
  // supplies it so every walk in one prompt shares it; absent, this walk mints
  // its own, which is the single-walk case.
  const settleAllowance = settle ?? freshSettleAllowance();

  while (queue.length > 0) {
    const { refSite, depth, name, viaAlias, parent } = queue.shift() as {
      refSite: SourceCursor;
      depth: number;
      name: string;
      viaAlias?: boolean;
      parent?: string;
    };
    if (visited.has(name)) {
      continue; // already emitted via another path
    }
    if (types.size >= bound.N_MAX) {
      droppedSet.add(name); // total-type cap: named, never silent
      continue;
    }
    // THE RENDERER'S OWN FAN-OUT CAP, APPLIED BEFORE THE ROUND TRIPS RATHER THAN
    // AFTER THEM. This parent has already emitted every child the caller's
    // renderer can walk, so resolving this one buys a definition, a hover and a
    // documentSymbol for a type nothing downstream can spend. Recorded as a drop,
    // never silent - it is a reachable type that did not make the shape.
    if (
      bound.B_MAX !== undefined &&
      parent !== undefined &&
      (emittedChildren.get(parent) ?? 0) >= bound.B_MAX
    ) {
      droppedSet.add(name);
      continue;
    }

    const defLoc = await safe(extractor.definition(refSite));
    if (!defLoc) {
      droppedSet.add(name); // unresolved reference: stop edge, recorded
      continue;
    }
    if (viaAlias === true && isRustSysrootDef(defLoc.uri)) {
      droppedSet.add(name); // tier 2 is for project targets; the std chase is refused on provenance
      continue;
    }
    const defCursor: SourceCursor = {
      uri: defLoc.uri,
      line: defLoc.range.startLine,
      character: defLoc.range.startCharacter,
    };

    // hover is RA-indexed and does NOT need the def file open, so it works even
    // for a cross-crate def we cannot sync; it is the field-shape floor.
    const hover = await hoverWithSettle(extractor, defCursor, settleAllowance);
    if (hover !== undefined && hooks?.refuseHover?.(hover.signature)) {
      droppedSet.add(name); // chrome hover (a type parameter, not a type): stop edge
      continue;
    }

    // membersOfType (documentSymbol) DOES need the def file open. Open it; if we
    // cannot, methods degrade to unknown (the cross-crate caveat).
    const defText = await openFile(defLoc.uri);
    let methods: string[] = [];
    let methodsResolved = false;
    // Hoisted out of the block below so the FIELD hook can see them. C# and
    // Python derive their fields from the resolved member list, not from a
    // hover, and by the time the walk asks for fields the members are already
    // in hand — resolving them twice would be a second chance to disagree.
    let resolvedMembers: readonly CompletionMember[] = [];
    if (defText !== undefined) {
      // A MACRO-GENERATED TYPE. The outline cannot see inside a macro invocation,
      // so its member list is empty however long the settle waits, and the one
      // source that can see the expansion is completion at an existing
      // `Type::` path. Rust only (no hooks), and gated on evidence a hand-written
      // declaration cannot produce: the definition sits inside an invocation and
      // the hover names a struct, enum or union, which rules out a trait, an
      // alias and a generic parameter. Std is skipped; the model knows it.
      const macroGen =
        hooks === undefined &&
        hover !== undefined &&
        !isRustSysrootDef(defLoc.uri) &&
        hoverDeclaresDataType(hover.signature, name) &&
        isInsideMacroInvocation(defText, defCursor);
      let members = macroGen
        ? ((await safe(extractor.membersOfType(defCursor))) ?? [])
        : await membersWithSettle(extractor, defCursor, name, hover !== undefined, settleAllowance, signatureCap);
      if (macroGen && members.length === 0) {
        const found = await macroMembersViaPath(extractor, defCursor, name, openFile);
        macroGenerated.push({
          type: name,
          ...(found.pathAt ? { pathAt: found.pathAt } : {}),
          memberCount: found.members.length,
          searched: found.searched,
          ...(found.unavailable ? { unavailable: true as const } : {}),
        });
        members = found.members;
      }
      // TWO PASSES, and they stay two. Visibility asks whether the target may
      // call the member at all and KEEPS when it cannot tell; role asks whether
      // the member belongs on THIS target's surface and drops a public instance
      // method at a construction target on purpose. Both are right, and merged
      // into one pass a construction target loses a public producer whose
      // declaration line happens to be unreadable — the drop-on-uncertainty
      // failure arriving through the other door.
      //
      // Both run HERE, over structured members, at every type the walk reaches
      // for visibility and only at the root for role (depth 0 is the walk's own
      // entry point; every other name arrives on an edge). Downstream the members
      // are rendered strings, where the facts these turn on — is this a callable,
      // is it the construction member, where is it declared — are only
      // recoverable by re-parsing text that was rendered to hide them.
      let visible = members;
      // The filter answers "can THIS TARGET call it", and a type whose own scope
      // the target already sits inside answers yes for every member it has. The
      // exemption is the language's, not this walk's: Rust modules, Go packages
      // and C#/TypeScript types draw the line in three different places.
      if (visibility && !visibility.exempt({ name, defUri: defLoc.uri }, visibility.target)) {
        const ctx: VisibilityContext = {
          lines: defText.split("\n"),
          typeName: name,
          typeSignature: hover?.signature,
        };
        visible = [];
        for (const m of members) {
          if (visibility.rule(m, ctx) === "non-public") {
            hidden.push({ type: name, member: m });
          } else {
            visible.push(m);
          }
        }
      }
      const narrowing = depth === 0 ? constructionStyle : undefined;
      const kept = narrowing
        ? visible.filter((m) => keepAtConstructionTarget(m, name, narrowing))
        : visible;
      if (narrowing) {
        narrowed.push(...visible.filter((m) => !kept.includes(m)));
      }
      // The last thing before rendering: give the language a chance to say how a
      // member has to be SPELLED, which needs the declaring file's text and is
      // therefore knowable here and nowhere downstream.
      const spelled = hooks?.rewriteMembers
        ? hooks.rewriteMembers(kept, hover?.signature, defText.split("\n"))
        : kept;
      resolvedMembers = spelled;
      methods = renderMethods(spelled, name, narrowing !== undefined);
      // AN ENUM'S VARIANTS ARE SPELLED BY THE LANGUAGE, and the spelling WINS
      // over whatever the member list rendered.
      //
      // Type.Variant is what a caller has to type. The variant's own rendered
      // member line is not: at best it is a bare name, at worst it is
      // `CONTINENTAL: Literal[0]`, which names the value and not the way to
      // reach it. This is the hole the v38 enum gate exists for - a repair round
      // once saw LodBand named and never learned a single variant.
      //
      // THE GATE USED TO BE `methods.length === 0`, and that was a proxy that
      // stopped holding. It assumed an enum always renders nothing, which is
      // true only of a transport that leaves variants signature-free. Python's
      // does not: the product's Python transport backfills every member's
      // signature from a hover, so its variants arrive WITH signatures, the
      // proxy read "this type rendered fine", and the enum leg never fired.
      // Measured by the phase 0 adversarial review: `pyShapeHooks.enumMemberLine`
      // has been dead IN THE PRODUCT since it was written, and the test that
      // covered it was green only because the HEADLESS transport had no backfill
      // and so accidentally satisfied the proxy.
      //
      // So the gate is now the hook's own answer. A hook that recognises the
      // type as an enum spells every variant it recognises; a hook that
      // recognises nothing changes nothing, which is every non-enum type and
      // every language with no hook at all.
      //
      // AND IT MERGES, it does not replace. Replacing was the v49 shape, and it
      // ate the enum's own methods: an `IntEnum` subclass declaring
      // `def describe(self) -> str` rendered `["LodBand.CONTINENTAL",
      // "LodBand.REGIONAL"]` and `describe` was gone from the prompt. The old
      // `methods.length === 0` gate hid that, because the leg never fired on a
      // type that rendered anything, so this is a loss that arrived from the
      // other side of the fix. The hook is asked of every member, the ones it
      // spells contribute their spelling, and the ones it declines keep the
      // exact line they would have rendered with no enum leg at all.
      //
      // Asked of `spelled`, not `kept`, because `spelled` is what renders and
      // the merge has to line the two up member by member. For C# that is the
      // same list by identity: `csQualifyStatics` returns an unsigned member
      // unchanged, and an enum variant is unsigned.
      if (enumMemberLine !== undefined) {
        const defLines = defText.split("\n");
        const variantLines: string[] = [];
        const survivors: CompletionMember[] = [];
        for (const m of spelled) {
          const line = enumMemberLine(m, name, hover?.signature, defLines);
          if (line !== undefined) {
            variantLines.push(line);
          } else {
            survivors.push(m);
          }
        }
        if (variantLines.length > 0) {
          methods = [...variantLines, ...renderMethods(survivors, name, narrowing !== undefined)];
        }
      }
      methodsResolved = true;
    }

    // The one place the stored signature is not the raw hover: rust-analyzer
    // elides parts of what it prints. A TUPLE VARIANT's payload
    // (`Constrained( /* … */ )` for `Constrained(u8)`), a STRUCT VARIANT's
    // payload (`Leader { /* … */ }`), and the whole tail of a member list past
    // its display cap (`/* … */` standing where a member would). Each deletes
    // exactly the fact the injection exists to supply. The def file is already
    // open two lines up, so the recovery costs no transport. It reads the
    // source, refuses on any disagreement with the hover, and returns the hover
    // byte for byte when it cannot prove the answer.
    //
    // Runs on the NO-HOOKS default path, which is Rust alone now that Go has
    // hooks. Go lost nothing by leaving: the recovery needs `enum <Name>` or
    // `struct <Name>` in the hover AND a Rust declaration body in the source,
    // and a gopls hover writes `type X struct`, which matches neither. Go's own
    // elision is a typed const set and a separate item.
    const raw = hover?.signature ?? "";
    const recovered = hooks === undefined ? recoverElidedSurface(raw, defText) : raw;
    // A TRAIT is the other Rust hole, and the opposite one: the hover is a bare
    // head (`pub trait Validate`) and documentSymbol reports no children, so
    // there is no elision marker and no member list — the server answered
    // empty, honestly. The signature is a trait's ENTIRE injected surface, so
    // it is recovered whole from the same def source, keyed on trait-shaped
    // hover plus empty members because that is all a trait leaves to key on.
    // Refusal returns the hover unchanged, so this cannot regress below the
    // four words the prompt carries today. Fields parse to nothing off a trait
    // surface - a trait has no fields to walk - but only because
    // splitTopLevelCommas does not count a return arrow's `>` as a close;
    // without that guard a method's param commas read as top-level and every
    // multi-parameter method sheds a phantom field that can ANCHOR on the
    // trait's own param-list lines and spend walk budget on junk edges.
    //
    // PROJECT traits only (goal decision rule 4): external traits ship dark
    // pending their own timed-read measurement, so a def in the sysroot or the
    // cargo registry refuses recovery and keeps today's bare head - the same
    // provenance family the alias chase applies at its own hop.
    const signature =
      hooks === undefined &&
      methods.length === 0 &&
      isBareTraitHover(recovered) &&
      !isRustSysrootDef(defLoc.uri) &&
      !isCargoRegistryDef(defLoc.uri)
        ? recoverTraitSurface(recovered, defText)
        : recovered;
    // Fields come off the RECOVERED signature, and that is the third loss being
    // repaired rather than a side effect. A cut member list prunes the walk's
    // GRAPH: `ServerMeta` hid `compression: CompressionMeta`, so nothing ever
    // resolved `CompressionMeta` at all. Recovery without this line restores the
    // line and still never follows the edge.
    //
    // Costs nothing where recovery refuses (the signature is then the raw hover,
    // byte for byte) and nothing in the four hooked languages (they never enter
    // the recovery). An enum still gains no FIELDS either way -
    // `parseStructHoverFields` needs name: Type at brace depth zero and a
    // variant's payload is inside its own parentheses or braces - which is
    // exactly why the line below reads its variants separately.
    const fields = parseFields(signature, resolvedMembers, defText === undefined ? [] : defText.split("\n"));
    // AND THE ENUM'S OWN STRUCTURE, which the line above cannot see. `fields`
    // wants `name: Type` at brace depth zero and no variant writes one, so
    // before this every Rust enum contributed zero edges and its payload types
    // were never resolved - the graph stopping at one hop in the place
    // data-oriented Rust puts its structure.
    //
    // Read off the RECOVERED signature for the same reason `fields` is: the
    // payloads restored by `recoverElidedSurface` are the only ones a hover with
    // a `/* … */` marker carries. Hooked languages never reach here; each sets
    // its own `parseFields` and none of them spells an enum this way.
    const variantPayloads = hooks === undefined ? parseEnumVariantPayloads(signature) : [];
    if (!hover && !methodsResolved) {
      droppedSet.add(name); // could resolve nothing about this reference
      continue;
    }

    visited.add(name);
    if (parent !== undefined) {
      emittedChildren.set(parent, (emittedChildren.get(parent) ?? 0) + 1);
    }
    const emittedType: DerivedType = { name, signature, fields, methods, methodsResolved, defUri: defLoc.uri };
    if (variantPayloads.length > 0) {
      // Absent rather than empty on every other type, so nothing downstream can
      // tell a struct apart from "an enum whose variants carry nothing".
      emittedType.variantPayloads = variantPayloads;
    }
    // Carried on the type rather than logged here: this function has no channel,
    // and the renderer that drops these members is the one that must say so.
    const cappedMembers = resolvedMembers
      .filter((m) => m.capped !== undefined)
      .map((m) => ({ name: m.name, cause: m.capped as "count" | "budget" | "unusable" }));
    if (cappedMembers.length > 0) {
      emittedType.cappedMembers = cappedMembers;
    }
    types.set(name, emittedType);

    if (depth >= bound.D_MAX) {
      // AT THE DEPTH FRONTIER, AND IT IS NAMED NOW.
      //
      // Every edge from here is refused by the bound, and until this it was
      // refused SILENTLY: the type was neither emitted nor added to `dropped`,
      // so a reader of the channel could not tell "no collaborator there" from
      // "a collaborator we chose not to expand". Measured on the real C# graph:
      // `JobStatus` sits at
      // `CustomerSite -> DpmMonitor -> RetroJob -> JobStatus`, depth 3, and it
      // is an ENUM, which is the exact shape the v38 enum gate exists for -
      // a repair round once saw a type named and never learned a variant.
      //
      // DISCLOSURE, NOT REACH. Depth does not move; these names are reported and
      // not walked. Kept separate from `dropped`, because dropped means a cap
      // refused a type the walk was ready to resolve, and this means the walk
      // never asked.
      for (const f of [...fields, ...variantPayloads]) {
        for (const cand of candidateTypesOf(f.typeName, stdNames)) {
          if (skipCandidate(cand, f.typeName) || visited.has(cand) || types.has(cand)) {
            continue;
          }
          frontierSet.add(cand);
        }
      }
      continue;
    }

    // TIER-2 ALIAS CHASE (Rust no-hooks path). An alias's hover is one line
    // and its documentSymbol has no children, so without this the name renders
    // its `type X = Y` line and nothing else while the surface the caller
    // needs lives on Y. The chase anchors a cursor on the RHS head ident in
    // the alias's OWN decl line and queues it as one more walk entry - same
    // caps, one extra hop, and the def-site provenance guard above decides
    // whether the target may be walked at all. `!viaAlias` is the single-hop
    // rule: a target that is itself an alias ships its own tier-1 line and
    // stops.
    if (hooks === undefined && viaAlias !== true && defText !== undefined) {
      const target = aliasChaseHead(signature, name);
      if (target !== undefined && !skipCandidate(target)) {
        const cur = aliasTargetCursor(defText, defLoc, target);
        if (cur) {
          emittedType.aliasTarget = target;
          if (!visited.has(target)) {
            queue.push({ refSite: cur, depth: depth + 1, name: target, viaAlias: true });
          }
        }
      }
    }

    // SIGNATURE-edge recursion (opt-in; C#): the collaborator graph a type
    // projects through its member SIGNATURES (return/param/property types), NOT
    // its fields — a C# hover has no field body, so the field-edge walk below is
    // dark for it. Fires only when the language sets signatureRefTypes AND the
    // extractor exposes the by-name resolver to anchor a referenced type
    // cross-project. Bounded by the SAME D_MAX (depth + 1) and N_MAX (the dequeue
    // cap), deduped via `visited` (emitted) and `queuedSig` (already anchored, so
    // a type two collaborators both reference is resolved once). Rust/TS/Python
    // set no hook, so this is skipped and the walk is byte-identical.
    if (signatureRefTypes && extractor.resolveTypeCursorByName) {
      for (const refType of signatureRefTypes(methods)) {
        if (stdNames.has(refType) || visited.has(refType) || queuedSig.has(refType)) {
          continue; // std stop-set, already emitted, or already anchored this walk
        }
        queuedSig.add(refType);
        const cur = await safe(extractor.resolveTypeCursorByName(refType));
        if (cur) {
          queue.push({ refSite: cur, depth: depth + 1, name: refType });
        } else {
          droppedSet.add(refType); // signature-named type we could not anchor — never silent
        }
      }
    }

    if (defText === undefined) {
      continue; // no def source to anchor FIELD edges in
    }
    const bodyRange = (hooks?.bodyLineRange ?? structBodyLineRange)(defText, defCursor);
    const defLines = defText.split("\n");
    // Field edges and VARIANT PAYLOAD edges walk the same loop, under the same
    // bounds, with the same never-silent drop. They differ in one thing only,
    // where the cursor comes from: a field is anchored by `name :` and a variant
    // by `Name(` / `Name {`.
    for (const f of [...fields.map((x) => ({ ...x, variant: false })), ...variantPayloads.map((x) => ({ ...x, variant: true }))]) {
      for (const cand of candidateTypesOf(f.typeName, stdNames)) {
        if (skipCandidate(cand, f.typeName)) {
          continue; // a generic-parameter name, not a concrete type to derive
        }
        if (visited.has(cand)) {
          continue; // already emitted (diamond) - not re-walked
        }
        const cur = bodyRange
          ? f.variant
            ? variantPayloadCursor(defLines, bodyRange, f.name, cand)
            : anchorFieldType(defLines, bodyRange, f.name, cand)
          : undefined;
        if (cur) {
          queue.push({
            refSite: { uri: defLoc.uri, line: cur.line, character: cur.character },
            depth: depth + 1,
            name: cand,
            parent: name,
          });
        } else {
          droppedSet.add(cand); // could not anchor the field's own type token — never silent
        }
      }
    }
  }

  // An alias's callable surface IS its chased target's: the def-site hop
  // resolved the target's members, and a value of the alias type calls exactly
  // those through the alias name. Copied AFTER the walk because the target
  // resolves later in the queue than the alias that named it. Single hop by
  // construction: a target that is itself an alias was never chased, so there
  // is nothing transitive to inherit here.
  for (const t of types.values()) {
    if (t.aliasTarget !== undefined && t.methods.length === 0) {
      const target = types.get(t.aliasTarget);
      if (target !== undefined && target.methods.length > 0) {
        t.methods = target.methods;
        t.methodsResolved = t.methodsResolved || target.methodsResolved;
      }
    }
  }

  // A name dropped at one edge may be emitted via another path; the drop log must
  // name only types that truly did NOT make the shape (disjoint from emitted) -
  // which is what `shapeSoFar` computes.
  return shapeSoFar();
}

/** The anatomy of a type-alias declaration head, read off ONE line: the
 *  declared name, the alias's OWN generic-parameter names, and the offset of
 *  the declaration's `=`.
 *
 *  The `=` is the first one at angle-bracket depth ZERO past the generics. A
 *  generic-parameter DEFAULT (`pub type Cache<K = MyKey> = Store<K>` - legal,
 *  idiomatic) puts an earlier `=` INSIDE the brackets, and cutting there
 *  chases the default type and copies ITS methods onto the alias - a wrong
 *  surface in the compiler's voice. An assoc binding in an old-style where
 *  clause (`where I: Iterator<Item = u32>`) hides its `=` the same way. ONE
 *  helper on purpose: the head parse and the cursor anchor must make the SAME
 *  cut, or the anchor silently agrees with a wrong parse and nothing refuses.
 *
 *  undefined when the text is not an alias head, the generics do not close on
 *  the decl's line, or no depth-zero `=` exists there. */
function aliasDeclAnatomy(
  text: string,
): { name: string; params: readonly string[]; eq: number } | undefined {
  const head = /(?:^|\n)[ \t]*(?:pub[ \t]*(?:\([^)]*\)[ \t]*)?)?type[ \t]+([A-Za-z_][A-Za-z0-9_]*)/.exec(
    text,
  );
  if (!head) {
    return undefined;
  }
  let i = head.index + head[0].length;
  const nl = text.indexOf("\n", i);
  const lineEnd = nl === -1 ? text.length : nl;
  const params: string[] = [];
  while (i < lineEnd && (text[i] === " " || text[i] === "\t")) {
    i++;
  }
  if (text[i] === "<") {
    const open = i;
    let depth = 0;
    let close = -1;
    for (let j = open; j < lineEnd; j++) {
      if (text[j] === "<") {
        depth++;
      } else if (text[j] === ">") {
        depth--;
        if (depth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close === -1) {
      return undefined; // generics that do not close on this line are not provable
    }
    // One parameter name per depth-1 comma segment. `'a` is a lifetime and
    // declares no type name; `const N: usize = 4` declares `N`; `K = MyKey`
    // and `T: Clone` declare their leading ident.
    let segStart = open + 1;
    let segDepth = 0;
    for (let j = open + 1; j <= close; j++) {
      const c = text[j];
      if (c === "<") {
        segDepth++;
      } else if (c === ">" && j < close) {
        segDepth = Math.max(0, segDepth - 1);
      }
      if ((c === "," && segDepth === 0) || j === close) {
        const p = /^(?:const[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(segStart, j).trim());
        if (p) {
          params.push(p[1]);
        }
        segStart = j + 1;
      }
    }
    i = close + 1;
  }
  let eq = -1;
  let depth = 0;
  for (let j = i; j < lineEnd; j++) {
    const c = text[j];
    if (c === "<") {
      depth++;
    } else if (c === ">" && text[j - 1] !== "-" && text[j - 1] !== "=") {
      depth = Math.max(0, depth - 1);
    } else if (c === "=" && depth === 0) {
      eq = j;
      break;
    }
  }
  if (eq === -1) {
    return undefined;
  }
  return { name: head[1], params, eq };
}

/** The target to chase out of an alias hover, or undefined. The hover must
 *  declare `type <name> = RHS` for THIS entry's name (a hover describing some
 *  other alias proves nothing), and the RHS must open with a DIRECT PascalCase
 *  ident, optionally behind `dyn`, that is NOT one of the alias's own generic
 *  parameters (`pub type Chan<Fut2> = Fut2` - the "target" is chrome, not a
 *  type, and walking it emits a junk def line). Everything else -
 *  `fn(u32) -> bool`, `[u8; N]`, a tuple, a path-qualified `ffi::RawHandle` -
 *  returns undefined: narrow on purpose, because an RHS this cannot read still
 *  ships its tier-1 line, while a wrong chase ships a wrong surface in the
 *  compiler's voice. */
function aliasChaseHead(signature: string, name: string): string | undefined {
  const decl = aliasDeclAnatomy(signature);
  if (!decl || decl.name !== name) {
    return undefined;
  }
  const nl = signature.indexOf("\n", decl.eq);
  const rhs = signature.slice(decl.eq + 1, nl === -1 ? signature.length : nl).trim();
  const head = /^(?:dyn[ \t]+)?([A-Z][A-Za-z0-9_]*)\b(?![ \t]*::)/.exec(rhs);
  if (!head || decl.params.includes(head[1])) {
    return undefined;
  }
  return head[1];
}

/** The chase cursor: the target ident inside the alias's own decl line in the
 *  DEF file, after the declaration's `=` (the SAME depth-aware cut as
 *  `aliasChaseHead`, via the shared anatomy - a first-`=` cut here would
 *  anchor a generic default's type and agree with the wrong parse). That
 *  position is the spike-3b/3c mechanism - the server resolves the target's
 *  definition from it, and members only answer at the def site the hop lands
 *  on. A decl whose RHS is not on the name's own line (a multi-line
 *  declaration) returns undefined and the chase is skipped: tier 1 still
 *  ships. */
function aliasTargetCursor(
  defText: string,
  defLoc: { uri: string; range: { startLine: number } },
  target: string,
): SourceCursor | undefined {
  const line = defText.split("\n")[defLoc.range.startLine];
  if (line === undefined) {
    return undefined;
  }
  const decl = aliasDeclAnatomy(line);
  if (!decl) {
    return undefined;
  }
  const m = new RegExp(`\\b${target}\\b`).exec(line.slice(decl.eq));
  if (!m) {
    return undefined;
  }
  return { uri: defLoc.uri, line: defLoc.range.startLine, character: decl.eq + m.index };
}

// A rendered method signature is constructor-shaped when its name is a known
// constructor (new/try_new/from/try_from/default/build/builder/with_*) OR it
// returns `Self` — the methods that BUILD the type, as opposed to consuming an
// instance. Case-insensitive on the name; the `-> Self` check is exact.
function isConstructorSig(sig: string): boolean {
  return (
    /^\s*(new|try_new|from|try_from|default|build|builder|with_[a-z0-9_]*)\s*[(<]/i.test(sig) ||
    /->\s*Self\b/.test(sig)
  );
}

/** The constructor-shaped signatures of every NON-root type in a resolved shape,
 *  each prefixed with its type (`Customer::new(display_name: String, ship_to:
 *  Address, tier: u8) -> Self`). test-gen injects these so a type with a private
 *  field is built via its constructor, not a struct literal that will not compile.
 *  Deterministic (shape insertion order), capped at MEMBER_CAP total lines.
 *  undefined when no non-root type has a constructor. */
export function nestedConstructors(shape: CrossFileShape, rootType: string): string | undefined {
  const lines: string[] = [];
  for (const [name, t] of shape.types) {
    if (name === rootType) {
      continue;
    }
    for (const sig of t.methods) {
      if (isConstructorSig(sig)) {
        lines.push(`${name}::${sig}`);
        if (lines.length >= MEMBER_CAP) {
          return lines.join("\n");
        }
      }
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/** Mark each private field of a Rust tuple struct's hover with a leading
 *  `private` block comment, so `pub struct TenantId(u128)` says its field
 *  cannot be written from outside the module.
 *
 *  rust-analyzer's hover prints a private tuple field as a bare type, which
 *  reads exactly like a public one, and a model shown `OrgId(U128)` writes
 *  `OrgId(1)`: E0423, three times in one live repair. A field carrying any `pub`
 *  (`pub`, `pub(crate)`) is left as written. Anything that is not a tuple struct
 *  named `name` comes back unchanged. */
export function markPrivateTupleFields(signature: string, name: string): string {
  const head = new RegExp(`\\bstruct\\s+${name}\\b`).exec(signature);
  if (!head) {
    return signature;
  }
  let open = head.index + head[0].length;
  while (/\s/.test(signature[open] ?? "")) {
    open++;
  }
  if (signature[open] === "<") {
    const generics = closeOf(signature, open, "<", ">");
    if (generics < 0) {
      return signature;
    }
    open = generics + 1;
    while (/\s/.test(signature[open] ?? "")) {
      open++;
    }
  }
  if (signature[open] !== "(") {
    return signature;
  }
  const close = closeOf(signature, open, "(", ")");
  if (close < 0) {
    return signature;
  }
  let out = "";
  let segStart = open + 1;
  let depth = 0;
  for (let i = open + 1; i <= close; i++) {
    const c = signature[i];
    if (i === close || (c === "," && depth === 0)) {
      out += markField(signature.slice(segStart, i)) + (i === close ? "" : ",");
      segStart = i + 1;
    } else if (c === "(" || c === "[" || c === "<") {
      depth++;
    } else if (c === ")" || c === "]" || (c === ">" && signature[i - 1] !== "-")) {
      depth--;
    }
  }
  return signature.slice(0, open + 1) + out + signature.slice(close);
}

// One tuple field's text, leading whitespace and attributes kept in place.
function markField(field: string): string {
  const lead = /^(\s*(?:#\[[^\]]*\]\s*)*)/.exec(field)?.[1] ?? "";
  const rest = field.slice(lead.length);
  // `/* … */` is rust-analyzer's own truncation of a long field list, not a field.
  if (rest.trim().length === 0 || /^pub\b/.test(rest) || rest.trimStart().startsWith("/*")) {
    return field;
  }
  return `${lead}/* private */ ${rest}`;
}

// The index of the delimiter closing the one at `open`, or -1.
function closeOf(text: string, open: number, o: string, c: string): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === o) {
      depth++;
    } else if (text[i] === c && !(c === ">" && text[i - 1] === "-")) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** Render one derived type's `def` — the struct text the data-shape walk emits.
 *  Prefers the raw rust-analyzer hover signature (byte-identical to the
 *  prefill's data-shape half); falls back to a synthesized `struct T { fields }`
 *  only when hover did not resolve (a cross-crate hover-only miss), so a derived
 *  type is never emitted as an empty def. Fields only; the method list rides its
 *  own API-surface block. */
export function renderDerivedDef(t: DerivedType): string {
  if (t.signature.length > 0) {
    return t.defUri === undefined || t.defUri.endsWith(".rs") ? markPrivateTupleFields(t.signature, t.name) : t.signature;
  }
  const fields = t.fields
    .map((f) => (f.typeName.length > 0 ? `    ${f.name}: ${f.typeName},` : `    ${f.name},`))
    .join("\n");
  return `struct ${t.name} {\n${fields}\n}`;
}

/** Adapt a resolved cross-file shape to the pure, synchronous `resolveStruct`
 *  edge-resolver `walkDataShape` (src/core/dataShape.ts) consumes — the ONE seam
 *  every path unifies onto. `def` is the rendered struct; `fields`
 *  carries only the walkable edges (a field's inner struct/enum types), each
 *  `isLocal` iff the resolver itself derived that type (so it is a real edge to
 *  recurse, not a std/unresolved stop). walkDataShape is untouched by the
 *  adaptation: the 2-D bound still governs emission.
 *  `hooks` swaps the def renderer and std stop-set; absent means Rust, unchanged. */
export function toResolveStruct(
  shape: CrossFileShape,
  hooks?: CrossFileShapeHooks,
): (typeName: string) => StructResolution | undefined {
  const renderDef = hooks?.renderDef ?? renderDerivedDef;
  const stdNames = hooks?.stdTypeNames ?? STD_TYPE_NAMES;
  return (typeName) => {
    const t = shape.types.get(typeName);
    if (!t) {
      return undefined;
    }
    const fields: StructResolution["fields"] = [];
    // A Rust enum's variant payloads are edges here alongside the fields, and
    // this is the seam that makes phase 12 worth anything: `walkDataShape` takes
    // its walkable edges from exactly this list, so a payload resolved into
    // `shape.types` and left out here would have bought extractor round trips
    // and zero prompt bytes. The blind oracle measured that before the fix was
    // written. They are carried on `variantPayloads` rather than merged into
    // `t.fields` because twenty other consumers read `fields`, two of them
    // shape-path admission gates.
    for (const f of [...t.fields, ...(t.variantPayloads ?? [])]) {
      for (const cand of candidateTypesOf(f.typeName, stdNames)) {
        // isLocal == "the resolver derived this type", i.e. a walkable edge.
        fields.push({ name: f.name, typeName: cand, isLocal: shape.types.has(cand) });
      }
    }
    if (t.aliasTarget !== undefined) {
      // The alias's one walkable edge (tier 2): the target's def renders right
      // after the alias's own `type X = Y` line, so the block speaks both
      // names and then shows the surface they share.
      fields.push({ name: t.name, typeName: t.aliasTarget, isLocal: shape.types.has(t.aliasTarget) });
    }
    return { def: renderDef(t), fields };
  };
}
