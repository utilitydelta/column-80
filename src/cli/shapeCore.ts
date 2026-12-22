/**
 * `c80 shape <TypeName>` — the one shape pipeline shared by the daemon (stdio
 * transports) and the TypeScript worker (where the Language Service lives).
 *
 * Calls the same pure core modules the extension's prefill calls
 * (`resolveCrossFileShape` + `walkDataShape` + `importLineFor`); never
 * `src/vscode/fnGen.ts`.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import {
  CrossFileBound,
  CrossFileShapeHooks,
  resolveCrossFileShape,
  shapeHooksFor,
  toResolveStruct,
} from "../core/crossFileShape";
import { walkDataShape } from "../core/dataShape";
import { importLineFor } from "../core/tightenRatify";
import { contextBoundsFor } from "../core/budgetProfile";
import { isPrimitiveAliasHover } from "../core/tsExtraction";
import { isGoExportedName, parseGoPackageClause } from "../core/goExtraction";
import { MEMBER_CAP, type CompletionMember, type SourceCursor, type SurfaceExtractor } from "../core/extraction";
import { canonicalRoot } from "./paths";
import { collectShapeDocs, type ShapeDefDocs, type ShapeDefLocation } from "./shapeDocs";
import { extractRustLeadingCfgAttributes, findEnclosingRustBlockCfgs } from "./bodyCore";
import { isInsideWorkspace } from "./callersCore";
import {
  inspectCSharpTypeAtLine,
  narrowRustIdentifierCursor,
  parseCSharpDocSymbolName,
  parseCSharpTypeName,
  parseGoQualifiedTypeName,
  skipCSharpStringOrChar,
  stripCSharpLineComment,
  type AmbiguousCandidate,
  type TypeResolveResult,
} from "./addressing";

const FRONTIER_SHAPE_BOUNDS = contextBoundsFor("frontier");
/** Shell-safe default token budget for single-type `c80 shape` (~8.8 KB,
 *  strictly under the 10 KB shell-truncation cap; `--budget 0` is unlimited). */
export const DEFAULT_SHAPE_BUDGET = 2200;
const UNLIMITED_SHAPE_TOKENS = 1_000_000_000;
const MAX_CROSS_MODULE_IMPL_FILES = 24;

export interface ShapeResult {
  typeName: string;
  languageId: string;
  definedIn?: string;
  definedLine?: number;
  importLine?: string;
  defs: Array<{ name: string; def: string }>;
  block: string;
  dropped: string[];
  droppedBy: Array<{ name: string; cause: string }>;
  macroGenerated?: string[];
  /** `--docs` only, daemon to CLI: written into `block`/`defs` and removed there. */
  defDocs?: ShapeDefDocs[];
}

/** Shell-safe default combined token budget for multi-type `c80 shape` batches
 *  (>= 2 types when `--budget` is omitted), keeping output well under 10,240B. */
export const DEFAULT_SHAPE_BATCH_BUDGET = 2200;
export const SHAPE_SHELL_SAFE_BYTES = 9500;

export type ShapeOutcomeData =
  | { status: "ok"; shape: ShapeResult; emittedDefKeys?: string[] }
  | { status: "not-found" }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[] };

/** The transports expose these document methods (and TS exposes checker-backed
 *  field modifiers and primitive-alias classification) outside the
 *  `SurfaceExtractor` interface. */
interface Openable {
  ensureOpen?(uri: string, text?: string): void | Promise<void>;
  openDocument?(uri: string, text: string): void;
  documentSymbols?(uri: string): Promise<unknown>;
  fieldModifiersOfType?(defCursor: SourceCursor): Map<string, FieldModifier>;
  isPrimitiveAliasType?(defCursor: SourceCursor): boolean;
  primitivePrototypeMemberNames?(defCursor: SourceCursor): Set<string>;
}

export interface ShapeParams {
  typeName: string;
  languageId?: string;
  targetFile?: string;
  budget: number;
  projectRoot?: string;
  /** Canonical keys (`canonicalDefFile\0TypeName` or `TypeName`) already rendered
   *  earlier in the same multi-type batch; transitive hits emit a 1-line
   *  `// <TypeName> (shown above)` note instead of repeating the full body. */
  seenTransitive?: readonly string[];
  /** True when invoked as a budgeted slot of `shapeBatch`: allows the data-shape
   *  walk to use full slot budget minus actual method reserve (instead of
   *  reserving 1/3 even for method-less types). */
  batchSlot?: boolean;
  /** Optional workspace root used to display relative file paths in budget footers. */
  workspaceRoot?: string;
  /** `--docs`: also collect doc summaries for the printed definitions. */
  docs?: boolean;
}

function canonicalUriKey(uri: string): string {
  if (uri.startsWith("file:")) {
    try {
      return canonicalRoot(fileURLToPath(uri));
    } catch {
      return uri;
    }
  }
  return uri;
}

/** Canonical deduplication key for a rendered shape definition within a batch. */
export function shapeDefKey(name: string, defUri?: string): string {
  return defUri !== undefined && defUri.length > 0 ? `${canonicalUriKey(defUri)}\u0000${name}` : name;
}

function isShownAbovePlaceholder(def: string): boolean {
  const trimmed = def.trim();
  return trimmed.startsWith("// ") && trimmed.endsWith(" (shown above)");
}

function readText(p: string): string | undefined {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

const TS_LANGUAGES = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);

const CS_CLI_EXTRA_STD_TYPE_NAMES = [
  "Random",
  "ImmutableArray",
  "ReadOnlyMemory",
  "IReadOnlySet",
  "Encoding",
  "Stopwatch",
  "TimeProvider",
  "BinaryPrimitives",
  "Regex",
  "JsonSerializer",
  "ConcurrentDictionary",
  "FileStream",
  "HttpClient",
  "CultureInfo",
  "StringComparison",
  "IDisposable",
  "IAsyncDisposable",
  "IEquatable",
  "IComparable",
];

/** C# BCL/framework types skipped by CLI shape walks and pack mining so
 *  decompiled metadata never bloats defs or pollutes `dropped`. */
export const CS_CLI_STD_TYPE_NAMES = new Set<string>([
  ...(shapeHooksFor("csharp")?.stdTypeNames ?? []),
  ...CS_CLI_EXTRA_STD_TYPE_NAMES,
]);

const CS_TYPE_SYMBOL_KINDS = new Set<number>([5, 10, 11, 23]);

/** True when a Roslyn URI points to source-generated, decompiled
 *  MetadataAsSource, non-file, or out-of-workspace code that shape walks
 *  should skip rather than expand or report as dropped. */
export function isNonWorkspaceCSharpUri(uri: string, projectRoot?: string): boolean {
  if (uri.startsWith("roslyn-source-generated://")) {
    return true;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    decoded = uri;
  }
  if (/[/\\]MetadataAsSource[/\\]/i.test(decoded)) {
    return true;
  }
  if (!uri.startsWith("file:")) {
    return true;
  }
  if (projectRoot !== undefined) {
    try {
      const fsPath = canonicalRoot(fileURLToPath(uri));
      const root = canonicalRoot(projectRoot);
      const rel = path.relative(root, fsPath);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

/** Extract a positional C# `record Name(params)` primary constructor clause
 *  from disk source lines starting at `declLine0`, or undefined when none. */
function extractCSharpRecordPrimaryParams(
  lines: readonly string[],
  declLine0: number,
  typeName: string,
): string | undefined {
  if (declLine0 < 0 || declLine0 >= lines.length) {
    return undefined;
  }
  const chunk = lines
    .slice(declLine0, Math.min(lines.length, declLine0 + 6))
    .map((l) => stripCSharpLineComment(l.replace(/^\uFEFF/, "")).trim())
    .join(" ");
  const escaped = typeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headMatch = new RegExp(`\\brecord(?:\\s+(?:class|struct))?\\s+${escaped}(?:\\s*<[^>]*>)?\\s*\\(`).exec(chunk);
  if (headMatch === null) {
    return undefined;
  }
  const openIdx = headMatch.index + headMatch[0].length - 1;
  let depth = 0;
  for (let i = openIdx; i < chunk.length; i++) {
    const strEnd = skipCSharpStringOrChar(chunk, i);
    if (strEnd >= 0) {
      i = strEnd - 1;
      continue;
    }
    const ch = chunk[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        const inner = chunk.slice(openIdx + 1, i).replace(/\s+/g, " ").trim();
        return `(${inner})`;
      }
    }
  }
  return undefined;
}

interface RawDocSymbol {
  name?: string;
  kind?: number;
  range?: { start?: { line?: number; character?: number }; end?: { line?: number; character?: number } };
  selectionRange?: { start?: { line?: number; character?: number } };
  children?: RawDocSymbol[];
}

function findCSharpTypeDocSymbol(
  nodes: readonly RawDocSymbol[],
  targetBareName: string,
  targetLine0: number | undefined,
): RawDocSymbol | undefined {
  let fallback: RawDocSymbol | undefined;
  const walk = (list: readonly RawDocSymbol[]): RawDocSymbol | undefined => {
    for (const node of list) {
      if (node.kind === 3) {
        const found = walk(node.children ?? []);
        if (found !== undefined) {
          return found;
        }
        continue;
      }
      if (typeof node.name === "string" && typeof node.kind === "number" && CS_TYPE_SYMBOL_KINDS.has(node.kind)) {
        const parsed = parseCSharpDocSymbolName(node.name);
        if (parsed.bareName === targetBareName) {
          const selLine = node.selectionRange?.start?.line ?? node.range?.start?.line;
          if (targetLine0 === undefined || selLine === targetLine0) {
            return node;
          }
          if (fallback === undefined) {
            fallback = node;
          }
        }
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        const nested = walk(node.children);
        if (nested !== undefined) {
          return nested;
        }
      }
    }
    return undefined;
  };
  return walk(nodes) ?? fallback;
}

function compactCSharpDeclHeader(
  lines: readonly string[],
  startLine0: number,
  endLine0: number,
  startChar0 = 0,
): string | undefined {
  if (startLine0 < 0 || startLine0 >= lines.length) {
    return undefined;
  }
  const limit = Math.min(lines.length - 1, Math.max(startLine0, Math.min(endLine0, startLine0 + 4)));
  const windowLines: string[] = [];
  for (let l = startLine0; l <= limit; l++) {
    // Slice raw line before stripping UTF-8 BOM so Roslyn's line-0 UTF-16
    // offsets (which count `\uFEFF` as col 0) align without shifting left.
    const sliced = l === startLine0 && startChar0 > 0 ? lines[l].slice(startChar0) : lines[l];
    windowLines.push(l === 0 ? sliced.replace(/^\uFEFF/, "") : sliced);
  }
  const text = windowLines.join("\n");
  let out = "";
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < text.length; i++) {
    const strEnd = skipCSharpStringOrChar(text, i);
    if (strEnd >= 0) {
      out += text.slice(i, strEnd);
      i = strEnd - 1;
      continue;
    }
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      out += " ";
      if (nl < 0) {
        break;
      }
      i = nl;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      out += " ";
      if (end < 0) {
        break;
      }
      i = end + 1;
      continue;
    }
    if (ch === "=" && text[i + 1] === ">") {
      out += "=>";
      i += 1;
      continue;
    }
    if (angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
      if (ch === ";") {
        out += ";";
        break;
      }
      if (ch === "{") {
        break;
      }
    }
    if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0) angle -= 1;
    else if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
    out += ch;
  }
  const joined = out.replace(/\s+/g, " ").trim();
  return joined.length > 0 ? joined : undefined;
}

function collectCSharpNestedSubtypeLines(
  rawSymbols: unknown,
  targetBareName: string,
  targetLine0: number | undefined,
  fileLines: readonly string[],
): string[] {
  if (!Array.isArray(rawSymbols)) {
    return [];
  }
  const container = findCSharpTypeDocSymbol(rawSymbols as RawDocSymbol[], targetBareName, targetLine0);
  if (container === undefined || !Array.isArray(container.children)) {
    return [];
  }
  const out: string[] = [];
  for (const child of container.children) {
    if (typeof child.kind !== "number" || !CS_TYPE_SYMBOL_KINDS.has(child.kind)) {
      continue;
    }
    const startLine = child.selectionRange?.start?.line ?? child.range?.start?.line;
    const endLine = child.range?.end?.line ?? startLine;
    if (typeof startLine !== "number") {
      continue;
    }
    const startChar0 =
      child.range?.start?.line === startLine && typeof child.range.start.character === "number"
        ? child.range.start.character
        : 0;
    const header = compactCSharpDeclHeader(
      fileLines,
      startLine,
      typeof endLine === "number" ? endLine : startLine,
      startChar0,
    );
    if (header !== undefined) {
      out.push(header);
    }
  }
  return out;
}

/** Splice compact nested C# subtype signatures into an enclosing type's def
 *  strictly within `maxTotalChars` so `--budget` is honored. */
export function appendCSharpNestedSubtypes(
  def: string,
  subtypeLines: readonly string[],
  maxTotalChars: number,
): string {
  if (subtypeLines.length === 0) {
    return def;
  }
  const trimmed = def.trimEnd();
  const hasClosingBrace = trimmed.includes("{\n") && trimmed.endsWith("\n}");
  const prefix = hasClosingBrace ? `${trimmed.slice(0, -2)}\n` : `${trimmed} {\n`;
  const suffix = "\n}";

  const kept: string[] = [];
  let used = prefix.length;
  for (let i = 0; i < subtypeLines.length; i++) {
    const line = `    ${subtypeLines[i]}`;
    const remaining = subtypeLines.length - (i + 1);
    const marker = remaining > 0 ? `\n    // ... ${remaining} more` : "";
    const add = (kept.length > 0 ? 1 : 0) + line.length;
    if (used + add + marker.length + suffix.length > maxTotalChars) {
      break;
    }
    kept.push(line);
    used += add;
  }
  if (kept.length === 0) {
    return def;
  }
  const omitted = subtypeLines.length - kept.length;
  const tail = omitted > 0 ? `\n    // ... ${omitted} more` : "";
  return `${prefix}${kept.join("\n")}${tail}${suffix}`;
}

interface FieldModifier {
  isReadonly: boolean;
  isOptional: boolean;
}

/** Find the first index in `text` at bracket/angle/paren/brace depth 0 where
 *  `match(ch, i)` is true, skipping quoted string literals and `=>` arrows. */
function findAtTopLevel(text: string, match: (ch: string, index: number) => boolean): number {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: string | undefined;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== undefined) {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "\"" || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "=" && text[i + 1] === ">") {
      i += 1;
      continue;
    }
    if (angle === 0 && paren === 0 && bracket === 0 && brace === 0 && match(ch, i)) {
      return i;
    }
    if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && angle > 0) {
      angle -= 1;
    } else if (ch === "(") {
      paren += 1;
    } else if (ch === ")" && paren > 0) {
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (ch === "{") {
      brace += 1;
    } else if (ch === "}" && brace > 0) {
      brace -= 1;
    }
  }
  return -1;
}

/** True when a TS quickinfo signature is a complete `type Name = <RHS>` alias.
 *  Unlike bodyless `interface`/`class`/`enum` quickinfo, TypeScript always
 *  includes the full RHS of a `type` alias (unions, tuples, arrays, `Map`,
 *  conditionals, aliases), so synthesizing `{ ... }` would destroy it. */
function isCompleteTypeAliasSignature(signature: string): boolean {
  const trimmed = signature.trim();
  if (!/^(?:export\s+)?(?:declare\s+)?type\b/.test(trimmed)) {
    return false;
  }
  const eq = findAtTopLevel(trimmed, (ch) => ch === "=");
  return eq >= 0 && trimmed.slice(eq + 1).trim().length > 0;
}

/** True when a TS quickinfo signature already contains a top-level `{ ... }`
 *  body (not merely a `{` nested inside `<T extends { ... }>` type constraints). */
function hasTopLevelBraceBody(signature: string): boolean {
  const trimmed = signature.trim();
  if (/^(?:export\s+)?(?:declare\s+)?type\b/.test(trimmed)) {
    const eq = findAtTopLevel(trimmed, (ch) => ch === "=");
    if (eq < 0) {
      return false;
    }
    const rhs = trimmed.slice(eq + 1).trim();
    return findAtTopLevel(rhs, (ch) => ch === "{") >= 0;
  }
  return findAtTopLevel(trimmed, (ch) => ch === "{") >= 0;
}

/** A TS quickinfo for an interface/class is just `interface Order` / `class Box`;
 *  the property types live on the resolved member list. Keeps `name` bare so
 *  `tsFieldTypeCursor` transitive walks match the source field token. */
function tsFieldsFromMembers(members: readonly CompletionMember[]): Array<{ name: string; typeName: string }> {
  const out: Array<{ name: string; typeName: string }> = [];
  for (const member of members) {
    if (member.kind !== "field" || member.signature === undefined) {
      continue;
    }
    const match = /^(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*:\s*(.+)$/.exec(member.signature.trim());
    if (match !== null) {
      out.push({ name: match[1], typeName: match[2].trim() });
    }
  }
  return out;
}

/** Preserve `class`/`abstract class`/`interface`/`enum`/`type` from quickinfo
 *  (including generic constraints containing `{ ... }`) instead of rewriting
 *  every bodyless TypeScript declaration into `interface`. */
function tsHeaderFromSignature(signature: string, name: string): string {
  const trimmed = signature.trim();
  if (/^(?:export\s+)?(?:declare\s+)?type\b/.test(trimmed)) {
    const eq = findAtTopLevel(trimmed, (ch) => ch === "=");
    if (eq >= 0) {
      return trimmed.slice(0, eq + 1).trim();
    }
    return `type ${name} =`;
  }
  if (/^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|enum|const\s+enum)\b/.test(trimmed)) {
    const stop = findAtTopLevel(trimmed, (ch) => ch === "{" || ch === "\n");
    return (stop >= 0 ? trimmed.slice(0, stop) : trimmed).trim();
  }
  return `interface ${name}`;
}

/** Nearest enclosing crate root (directory holding `Cargo.toml`) for a Rust
 *  defining file, so workspace members import relative to their own crate's
 *  `src/lib.rs` / `src/main.rs` rather than the workspace root. */
function rustCrateRootFor(definedIn: string, fallbackRoot: string): string {
  let dir = path.dirname(definedIn);
  for (;;) {
    if (fs.existsSync(path.join(dir, "Cargo.toml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return fallbackRoot;
    }
    dir = parent;
  }
}

/** The file a Rust caller would import the type into. Prefers `src/lib.rs`
 *  when present and never crosses from `src/lib.rs` into `src/main.rs` (a
 *  binary crate cannot `use crate::X;` for items defined in `src/lib.rs`). */
function rustConsumerFile(projectRoot: string, definedIn: string): string {
  const crateRoot = rustCrateRootFor(definedIn, projectRoot);
  const libRs = path.join(crateRoot, "src", "lib.rs");
  if (fs.existsSync(libRs)) {
    return canonicalRoot(libRs);
  }
  const mainRs = path.join(crateRoot, "src", "main.rs");
  if (fs.existsSync(mainRs)) {
    return canonicalRoot(mainRs);
  }
  return definedIn;
}

/** True for callable method signatures (`bump(): number`, `total(&self) -> u64`,
 *  `map<T>(fn: ...): T[]`) and false for field/property declarations, including
 *  function-typed properties (`onChange: ((n: number) => void) | undefined`). */
function isCallableMethodLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("(")) {
    return false;
  }
  // A property signature has `name?:` or `name:` before any parameter list.
  if (/^(?:(?:public|protected|private|static|readonly)\s+)*[A-Za-z_$][\w$]*\??\s*:/.test(trimmed)) {
    return false;
  }
  return true;
}

export function leadingMemberIdent(line: string): string | undefined {
  let rest = line.trim();
  while (rest.startsWith("#[")) {
    const end = skipRustAttrBrackets(rest, 1);
    if (end < 0) {
      break;
    }
    rest = rest.slice(end).trimStart();
  }
  const m =
    /^(?:(?:pub(?:\s*\([^)]*\))?|public|protected|private|static|readonly|default|const|async|unsafe|override|abstract)\s+)*(?:(?:fn|func|def)\s+)?([\p{L}_$][\p{L}\p{Nd}_$]*)/u.exec(
      rest,
    );
  return m?.[1];
}

function shapeHooksForCli(
  languageId: string,
  consumePendingModifiers: () => Map<string, FieldModifier> | undefined,
  defPosByType?: Map<string, { uri: string; line: number }>,
  fileLineCache?: Map<string, string[] | undefined>,
): CrossFileShapeHooks | undefined {
  const base = shapeHooksFor(languageId);
  if (base === undefined) {
    return undefined;
  }
  if (languageId === "csharp") {
    return {
      ...base,
      stdTypeNames: CS_CLI_STD_TYPE_NAMES,
      skipCandidate: (name) => /^[A-Z]$/.test(name),
      enumMemberLine: (member, typeName, typeSignature) =>
        /^(?:(?:public|internal|private|protected|file)\s+)*enum\b/.test((typeSignature ?? "").trim()) &&
        member.kind === "field" &&
        (member.signature === undefined || !member.signature.includes(" : "))
          ? `${typeName}.${member.name}`
          : undefined,
      renderDef: (derived) => {
        let head = derived.signature.length > 0 ? derived.signature.trim() : `class ${derived.name}`;
        if (/^(?:(?:public|internal|private|protected|file)\s+)*enum\b/.test(head)) {
          const variants = derived.methods
            .filter((line) => !isCallableMethodLine(line))
            .map((line) => {
              const trimmed = line.trim();
              const prefix = `${derived.name}.`;
              if (trimmed.startsWith(prefix)) {
                return trimmed.slice(prefix.length).trim();
              }
              const dot = trimmed.lastIndexOf(".");
              return dot >= 0 ? trimmed.slice(dot + 1).trim() : trimmed;
            })
            .filter((v) => v.length > 0);
          if (variants.length > 0) {
            const singleLine = `${head} { ${variants.join(", ")} }`;
            if (singleLine.length <= 120) {
              return singleLine;
            }
            return `${head} {\n${variants.map((v) => `    ${v},`).join("\n")}\n}`;
          }
          return head;
        }
        if (!head.includes("(") && fileLineCache !== undefined) {
          const pos = defPosByType?.get(derived.name);
          const defUri = pos?.uri ?? derived.defUri;
          if (defUri !== undefined && pos !== undefined) {
            try {
              const fsPath = canonicalRoot(fileURLToPath(defUri));
              const lines = readLinesCached(fsPath, fileLineCache);
              const primaryParams =
                lines !== undefined ? extractCSharpRecordPrimaryParams(lines, pos.line, derived.name) : undefined;
              if (primaryParams !== undefined) {
                head = `${head}${primaryParams}`;
              }
            } catch {
              // non-file URI: keep hover head as-is
            }
          }
        }
        if (derived.fields.length === 0) {
          return head;
        }
        const body = derived.fields.map((f) => `    ${f.name} : ${f.typeName}`).join("\n");
        return `${head} {\n${body}\n}`;
      },
    };
  }
  if (!TS_LANGUAGES.has(languageId)) {
    return base;
  }
  // Scoped to a single shapeWithExtractor run: stores checker-backed `readonly`
  // and `?` flags without changing `f.name` (which tsFieldTypeCursor matches bare).
  const modifiersByType = new Map<string, Map<string, FieldModifier>>();
  return {
    ...base,
    parseFields: (signature, members, defLines) => {
      const pendingMods = consumePendingModifiers();
      if (isPrimitiveAliasHover(signature)) {
        return [];
      }
      const fromHover = base.parseFields(signature, members, defLines);
      const fields = fromHover.length > 0 ? fromHover : tsFieldsFromMembers(members);
      const typeMatch =
        signature !== undefined
          ? /\b(?:class|interface|type|enum)\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/.exec(signature)
          : null;
      if (typeMatch !== null && pendingMods !== undefined && pendingMods.size > 0) {
        const fullName = typeMatch[1];
        const bareName = fullName.split(".").pop() ?? fullName;
        modifiersByType.set(bareName, pendingMods);
        if (fullName !== bareName) {
          modifiersByType.set(fullName, pendingMods);
        }
      }
      return fields;
    },
    // Headless TS quickinfo for an interface/class/enum has NO body (`interface
    // Order`, `class Box`). Synthesize the body from resolved fields while
    // preserving the real declaration header and checker-backed `readonly`/`?`.
    // Complete `type Name = <RHS>` aliases stay verbatim so non-object types
    // (unions, tuples, arrays, Map/Set, conditionals) are never fabricated into `{}`.
    renderDef: (derived) => {
      if (
        derived.fields.length === 0 ||
        hasTopLevelBraceBody(derived.signature) ||
        isCompleteTypeAliasSignature(derived.signature) ||
        isPrimitiveAliasHover(derived.signature)
      ) {
        return base.renderDef(derived);
      }
      const header = tsHeaderFromSignature(derived.signature, derived.name);
      const isEnum = /(?:^|\s)enum\b/.test(header);
      const mods = modifiersByType.get(derived.name);
      const fields = derived.fields
        .map((f) => {
          if (isEnum) {
            return `  ${f.name},`;
          }
          const mod = mods?.get(f.name);
          const ro = mod?.isReadonly ? "readonly " : "";
          const opt = mod?.isOptional ? "?" : "";
          return `  ${ro}${f.name}${opt}: ${f.typeName};`;
        })
        .join("\n");
      return `${header} {\n${fields}\n}`;
    },
  };
}

/** Compute the data-shape walk token cap with strict root-type field priority:
 *  the queried root type's declaration + fields gets first claim on `budget`
 *  ahead of transitive nested types AND overflow inherent methods. Only the
 *  surplus remaining after the root def may reserve up to 1/3 for methods. */
export function computeRootPriorityWalkBudget(params: {
  budget: number;
  rootDefChars: number;
  methodsCharNeed: number;
}): { walkTokMax: number; methodReserveTok: number } {
  if (params.budget <= 0) {
    return { walkTokMax: UNLIMITED_SHAPE_TOKENS, methodReserveTok: 0 };
  }
  const rootNeedTok = params.rootDefChars > 0 ? Math.ceil((params.rootDefChars + 4) / 4) : 0;
  const surplusAfterRoot = Math.max(0, params.budget - rootNeedTok);
  const methodReserveTok =
    params.methodsCharNeed > 0 && surplusAfterRoot > 0
      ? Math.min(Math.floor(surplusAfterRoot / 3), Math.ceil(params.methodsCharNeed / 4))
      : 0;
  return {
    walkTokMax: Math.max(1, params.budget - methodReserveTok),
    methodReserveTok,
  };
}

/** Fit `Methods of \`typeName\`:` into the remaining UTF-8 byte budget so a
 *  tight `--budget` never appends an unbounded method list or an orphan
 *  `// in <path>` provenance comment with zero methods underneath. */
function renderBudgetedMethods(
  typeName: string,
  methods: readonly string[],
  remainingBytes: number,
): { block: string; omittedCount: number } {
  const totalMethodLines = methods.filter((line) => !line.startsWith("// in ")).length;
  if (totalMethodLines === 0 || remainingBytes <= 0) {
    return { block: "", omittedCount: totalMethodLines };
  }
  const header = `Methods of \`${typeName}\`:`;
  const headerBytes = Buffer.byteLength(header, "utf8");
  if (headerBytes + 1 >= remainingBytes) {
    return { block: "", omittedCount: totalMethodLines };
  }
  const kept: string[] = [];
  let keptMethodLines = 0;
  let used = headerBytes;
  for (let i = 0; i < methods.length; i++) {
    const line = methods[i];
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (line.startsWith("// in ")) {
      const next = methods[i + 1];
      if (next === undefined || next.startsWith("// in ")) {
        continue;
      }
      const pairCost = 1 + lineBytes + 1 + Buffer.byteLength(next, "utf8");
      if (used + pairCost > remainingBytes) {
        break;
      }
      kept.push(line);
      used += 1 + lineBytes;
      continue;
    }
    const cost = 1 + lineBytes;
    if (used + cost > remainingBytes) {
      break;
    }
    kept.push(line);
    keptMethodLines += 1;
    used += cost;
  }
  while (kept.length > 0 && kept[kept.length - 1].startsWith("// in ")) {
    kept.pop();
  }
  return {
    block: kept.length > 0 ? `${header}\n${kept.join("\n")}` : "",
    omittedCount: Math.max(0, totalMethodLines - keptMethodLines),
  };
}

function formatShapeOmittedFooter(
  definedInFile: string | undefined,
  workspaceRoot: string | undefined,
): string {
  let shown = "<file>";
  if (definedInFile !== undefined) {
    if (workspaceRoot !== undefined) {
      const realFile = canonicalRoot(definedInFile);
      const realRoot = canonicalRoot(workspaceRoot);
      const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      if (realFile === realRoot || realFile.startsWith(prefix)) {
        const rel = path.relative(realRoot, realFile);
        if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          shown = rel.split(path.sep).join("/");
        }
      }
    }
    if (shown === "<file>") {
      shown = path.basename(definedInFile);
    }
  }
  return `... (omitted by --budget; split batch into fewer types or run c80 outline ${shown} --match <re>)`;
}

/** Slice `text` so its UTF-8 byte length (including `suffix` when truncated)
 *  stays strictly `<= maxBytes`, never splitting a multi-byte UTF-8 sequence or
 *  UTF-16 surrogate pair. */
export function sliceUtf8Safe(text: string, maxBytes: number, suffix = " ..."): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const targetBytes = Math.max(0, maxBytes - suffixBytes);
  if (targetBytes === 0) {
    return suffixBytes <= maxBytes ? suffix : "";
  }
  let usedBytes = 0;
  let cutIdx = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (usedBytes + cpBytes > targetBytes) {
      break;
    }
    usedBytes += cpBytes;
    i += step;
    cutIdx = i;
  }
  return `${text.slice(0, cutIdx).trimEnd()}${suffix}`;
}

function trimRootDefToUtf8Bytes(defText: string, maxBytes: number): string {
  if (Buffer.byteLength(defText, "utf8") <= maxBytes) {
    return defText;
  }
  const lines = defText.split("\n");
  if (lines.length <= 1) {
    return sliceUtf8Safe(lines[0] ?? "", maxBytes, " ...");
  }
  const lastLine = lines[lines.length - 1];
  const hasClosingBrace = /^\s*[}\]]\s*;?\s*$/.test(lastLine);
  const marker = "  // ...";
  const tailLines = hasClosingBrace ? [marker, lastLine] : [marker];
  const tailBytes = Buffer.byteLength(`\n${tailLines.join("\n")}`, "utf8");
  const headBudget = maxBytes - tailBytes;
  if (headBudget <= 0) {
    return sliceUtf8Safe(lines[0], maxBytes, " ...");
  }
  const firstLine =
    Buffer.byteLength(lines[0], "utf8") > headBudget ? sliceUtf8Safe(lines[0], headBudget, " ...") : lines[0];
  const kept: string[] = [firstLine];
  let used = Buffer.byteLength(firstLine, "utf8");
  const limit = hasClosingBrace ? lines.length - 1 : lines.length;
  for (let i = 1; i < limit; i++) {
    const cost = 1 + Buffer.byteLength(lines[i], "utf8");
    if (used + cost + tailBytes > maxBytes) {
      break;
    }
    kept.push(lines[i]);
    used += cost;
  }
  const assembled = [...kept, ...tailLines].join("\n");
  if (Buffer.byteLength(assembled, "utf8") <= maxBytes) {
    return assembled;
  }
  return sliceUtf8Safe(lines[0], maxBytes, " ...");
}

// ---------------------------------------------------------------------------
// Rust method visibility, `#[cfg(...)]` fidelity, and cross-module inherent impls
// ---------------------------------------------------------------------------

interface RustMethodEntry {
  baseSig: string;
  cfgs: readonly string[];
}

function stripRustCommentsText(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      out += " ";
      if (nl < 0) {
        break;
      }
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      out += " ";
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawStringAt(text, i);
      if (rawEnd >= 0) {
        out += text.slice(i, rawEnd);
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function skipRustRawStringAt(src: string, start: number): number {
  const prev = start > 0 ? src[start - 1] : "";
  if (/[A-Za-z0-9_]/.test(prev)) {
    return -1;
  }
  let rIdx = start;
  if ((src[start] === "b" || src[start] === "c") && src[start + 1] === "r") {
    rIdx = start + 1;
  }
  if (src[rIdx] !== "r") {
    return -1;
  }
  let k = rIdx + 1;
  while (k < src.length && src[k] === "#") {
    k += 1;
  }
  if (src[k] !== '"') {
    return -1;
  }
  const hashes = k - (rIdx + 1);
  let i = k + 1;
  while (i < src.length) {
    if (src[i] === '"') {
      let matched = true;
      for (let h = 1; h <= hashes; h++) {
        if (src[i + h] !== "#") {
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
  return src.length;
}

function normalizeRustVisibility(rawVis: string): string {
  const collapsed = rawVis.replace(/\s+/g, " ").trim();
  if (!collapsed.startsWith("pub")) {
    return "";
  }
  const parenMatch = /^pub\s*\(\s*(.+?)\s*\)$/.exec(collapsed);
  if (parenMatch === null) {
    return collapsed === "pub" ? "pub" : "";
  }
  const inner = parenMatch[1].replace(/\s*::\s*/g, "::").replace(/\s+/g, " ").trim();
  return `pub(${inner})`;
}

function parseRustFnQualifiersBeforeFn(prefixRaw: string): { vis: string; quals: string } {
  let rest = stripRustCommentsText(prefixRaw);
  // Strip any outer attributes (`#[inline]`, `#[cfg(...)]`) sitting inline on the
  // same line before the visibility/fn keywords.
  let cleaned = "";
  let i = 0;
  while (i < rest.length) {
    if (rest[i] === "#" && rest[i + 1] === "[") {
      const end = skipRustAttrBrackets(rest, i + 1);
      if (end > i) {
        cleaned += " ";
        i = end;
        continue;
      }
    }
    cleaned += rest[i];
    i += 1;
  }
  // If multiple statements/blocks share a line, keep only the tail after `{` or `;`.
  const lastSep = Math.max(cleaned.lastIndexOf("{"), cleaned.lastIndexOf(";"));
  rest = (lastSep >= 0 ? cleaned.slice(lastSep + 1) : cleaned).replace(/\s+/g, " ").trim();

  let vis = "";
  const visMatch = /^pub(?:\s*\([^)]*\))?(?=\s|$)/.exec(rest);
  if (visMatch !== null) {
    vis = normalizeRustVisibility(visMatch[0]);
    rest = rest.slice(visMatch[0].length).trimStart();
  }

  const quals: string[] = [];
  for (;;) {
    const qMatch = /^(default|const|async|unsafe|extern(?:\s+"[^"]*")?)(?=\s|$)/.exec(rest);
    if (qMatch === null) {
      break;
    }
    quals.push(qMatch[1].replace(/\s+/g, " ").trim());
    rest = rest.slice(qMatch[0].length).trimStart();
  }
  return { vis, quals: quals.join(" ") };
}

function extractRustFnPrefixAtLine(
  lines: readonly string[],
  declLine0: number,
  fnName: string,
): { vis: string; quals: string } | undefined {
  if (declLine0 < 0 || declLine0 >= lines.length) {
    return undefined;
  }
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fnRe = new RegExp(`\\bfn\\s+${escaped}\\b`);

  let start0 = declLine0;
  for (let back = 1; back <= 3 && start0 > 0; back++) {
    const prev = (lines[start0 - 1] ?? "").trim();
    if (
      prev.length === 0 ||
      prev.startsWith("#[") ||
      prev.startsWith("//") ||
      prev.endsWith(";") ||
      prev.endsWith("{") ||
      prev.endsWith("}") ||
      prev.endsWith("]")
    ) {
      break;
    }
    start0 -= 1;
  }
  const chunk = lines.slice(start0, Math.min(lines.length, declLine0 + 2)).join("\n");
  const match = fnRe.exec(chunk);
  if (match === null) {
    return undefined;
  }
  return parseRustFnQualifiersBeforeFn(chunk.slice(0, match.index));
}

function stripLeadingRustFnHeader(sig: string): string {
  let rest = sig.trim();
  while (rest.startsWith("#[")) {
    const end = skipRustAttrBrackets(rest, 1);
    if (end < 0) {
      break;
    }
    rest = rest.slice(end).trimStart();
  }
  rest = rest.replace(/^pub(?:\s*\([^)]*\))?\s+/, "");
  rest = rest.replace(/^(?:(?:default|const|async|unsafe|extern(?:\s+"[^"]*")?)\s+)*/, "");
  rest = rest.replace(/^fn\s+/, "");
  return rest.trim();
}

function findBalancedRustParenClose(text: string, openIdx: number): number {
  if (text[openIdx] !== "(") {
    return -1;
  }
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '"') {
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function normalizeRustCfgPredicate(raw: string): string {
  return raw
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s*=\s*/g, " = ")
    .replace(/\s+,/g, ",")
    .replace(/,\s+/g, ", ")
    .replace(/,\s*\)/g, ")")
    .trim();
}

function extractSingleRustCfgInner(rawCfg: string): string | undefined {
  const normalized = normalizeRustCfgAttrText(rawCfg);
  const head = /^#\[\s*cfg\s*\(/.exec(normalized);
  if (head === null || !normalized.endsWith("]")) {
    return undefined;
  }
  const openParen = head[0].length - 1;
  const closeParen = findBalancedRustParenClose(normalized, openParen);
  if (closeParen < 0) {
    return undefined;
  }
  // Reject stacked attributes such as `#[cfg(a)] #[cfg(b)]` where the first `)`
  // closes before the final `]`.
  if (normalized.slice(closeParen + 1).trim() !== "]") {
    return undefined;
  }
  return normalizeRustCfgPredicate(normalized.slice(openParen + 1, closeParen));
}

function unwrapRustCfgNot(pred: string): string | undefined {
  const head = /^not\s*\(/.exec(pred);
  if (head === null) {
    return undefined;
  }
  const openParen = head[0].length - 1;
  const closeParen = findBalancedRustParenClose(pred, openParen);
  if (closeParen !== pred.length - 1) {
    return undefined;
  }
  return normalizeRustCfgPredicate(pred.slice(openParen + 1, closeParen));
}

/** True ONLY when either `#[cfg]` key is empty (unconditional) or the two keys
 *  are exact logical complements `#[cfg(X)]` and `#[cfg(not(X))]` (normalized
 *  whitespace). Distinct non-complementary guards like `feature = "feat_a"` vs
 *  `feature = "feat_b"` return `false`. */
export function areComplementaryRustCfgs(a: string, b: string): boolean {
  const ta = a.trim();
  const tb = b.trim();
  if (ta.length === 0 || tb.length === 0) {
    return true;
  }
  const innerA = extractSingleRustCfgInner(ta);
  const innerB = extractSingleRustCfgInner(tb);
  if (innerA === undefined || innerB === undefined) {
    return false;
  }
  const negA = unwrapRustCfgNot(innerA);
  if (negA !== undefined && negA === innerB) {
    return true;
  }
  const negB = unwrapRustCfgNot(innerB);
  if (negB !== undefined && negB === innerA) {
    return true;
  }
  return false;
}

function dedupeRustMethodEntries(entries: readonly RustMethodEntry[]): string[] {
  const byBase = new Map<string, { baseSig: string; unconditional: boolean; cfgKeys: string[] }>();
  for (const entry of entries) {
    const baseSig = entry.baseSig.trim();
    if (baseSig.length === 0) {
      continue;
    }
    const cfgKey = entry.cfgs.join(" ").trim();
    const existing = byBase.get(baseSig);
    if (existing === undefined) {
      byBase.set(baseSig, {
        baseSig,
        unconditional: cfgKey.length === 0,
        cfgKeys: cfgKey.length === 0 ? [] : [cfgKey],
      });
      continue;
    }
    if (existing.unconditional) {
      continue;
    }
    if (cfgKey.length === 0) {
      existing.unconditional = true;
      existing.cfgKeys = [];
      continue;
    }
    if (existing.cfgKeys.includes(cfgKey)) {
      continue;
    }
    if (existing.cfgKeys.some((prev) => areComplementaryRustCfgs(prev, cfgKey))) {
      existing.unconditional = true;
      existing.cfgKeys = [];
      continue;
    }
    existing.cfgKeys.push(cfgKey);
  }
  const out: string[] = [];
  for (const group of byBase.values()) {
    if (group.unconditional) {
      out.push(group.baseSig);
    } else {
      for (const cfgKey of group.cfgKeys) {
        out.push(`${cfgKey} ${group.baseSig}`);
      }
    }
  }
  return out;
}

/** Decorate same-file Rust methods with their exact source visibility prefix
 *  (`pub`, `pub(crate)`, `pub(super)`, `pub(in ...)`, or private) and leading
 *  `#[cfg(...)]` attributes, deduplicating identical or complementary-cfg arms
 *  in first-seen order. Leaves synthetic members without `declLine` untouched. */
export function decorateRustSameFileMethods(
  rootMethods: readonly string[],
  rootMembers: readonly CompletionMember[] | undefined,
  fileLines: readonly string[] | undefined,
): string[] {
  if (rootMethods.length === 0) {
    return [];
  }
  const callables = (rootMembers ?? []).filter((m) => m.kind === "method" || m.kind === "function");
  const used = new Set<number>();

  const takeMatchingMember = (line: string): CompletionMember | undefined => {
    const trimmed = line.trim();
    for (let i = 0; i < callables.length; i++) {
      if (!used.has(i) && callables[i].signature?.trim() === trimmed) {
        used.add(i);
        return callables[i];
      }
    }
    const ident = leadingMemberIdent(trimmed);
    if (ident !== undefined) {
      for (let i = 0; i < callables.length; i++) {
        if (!used.has(i) && callables[i].name === ident) {
          used.add(i);
          return callables[i];
        }
      }
    }
    return undefined;
  };

  const entries: RustMethodEntry[] = [];
  for (const line of rootMethods) {
    const member = takeMatchingMember(line);
    if (member === undefined || member.declLine === undefined || fileLines === undefined) {
      entries.push({ baseSig: line.trim(), cfgs: [] });
      continue;
    }
    const prefix = extractRustFnPrefixAtLine(fileLines, member.declLine, member.name);
    if (prefix === undefined) {
      entries.push({ baseSig: line.trim(), cfgs: [] });
      continue;
    }
    const itemCfgs = extractRustLeadingCfgAttributes(fileLines, member.declLine, member.declLine);
    const blockCfgs = findEnclosingRustBlockCfgs(
      fileLines,
      member.declLine,
      member.selectionRange?.start.character,
    );
    const cfgs: string[] = [];
    for (const c of [...blockCfgs, ...itemCfgs]) {
      if (!cfgs.includes(c)) {
        cfgs.push(c);
      }
    }
    const bareSig = stripLeadingRustFnHeader(line);
    const baseSig = [prefix.vis, prefix.quals, "fn", bareSig].filter((p) => p.length > 0).join(" ");
    entries.push({ baseSig, cfgs });
  }
  return dedupeRustMethodEntries(entries);
}

function skipRustBalanced(src: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    const next = src[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipRustBlockComment(src, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawStringAt(src, i);
      if (rawEnd >= 0) {
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(src, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(src.slice(i, i + 16));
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
  return i;
}

function skipRustAngleExpr(src: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    const next = src[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipRustBlockComment(src, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawStringAt(src, i);
      if (rawEnd >= 0) {
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(src, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(src.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "(") {
      i = skipRustBalanced(src, i, "(", ")");
      continue;
    }
    if (ch === "[") {
      i = skipRustBalanced(src, i, "[", "]");
      continue;
    }
    if (ch === "{") {
      i = skipRustBalanced(src, i, "{", "}");
      continue;
    }
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">" && src[i - 1] !== "-" && src[i - 1] !== "=") {
      depth -= 1;
    }
    i += 1;
  }
  return i;
}

function isRustCfgAttrText(rawAttr: string): boolean {
  return /^#\[\s*cfg\s*\(/.test(rawAttr);
}

function normalizeRustCfgAttrText(rawAttr: string): string {
  return stripRustCommentsText(rawAttr)
    .replace(/\s+/g, " ")
    .replace(/^#\[\s*/, "#[")
    .replace(/\s*\]$/, "]")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",")
    .replace(/,\s*\)/g, ")")
    .trim();
}

function skipRustHeaderTrivia(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const next = src[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipRustBlockComment(src, i);
      continue;
    }
    break;
  }
  return i;
}

function readRustHeaderIdent(src: string, pos: number): { word: string; start: number; end: number } | undefined {
  let i = pos;
  if (src[i] === "r" && src[i + 1] === "#" && /[A-Za-z_]/.test(src[i + 2] ?? "")) {
    const start = i;
    i += 2;
    let end = i + 1;
    while (end < src.length && /[A-Za-z0-9_]/.test(src[end])) {
      end += 1;
    }
    return { word: src.slice(i, end), start, end };
  }
  if (!/[A-Za-z_]/.test(src[i] ?? "")) {
    return undefined;
  }
  let end = i + 1;
  while (end < src.length && /[A-Za-z0-9_]/.test(src[end])) {
    end += 1;
  }
  return { word: src.slice(i, end), start: i, end };
}

export interface RustSelfTypeSpan {
  /** 0-based raw character offset in `rawHeader` where the self-type path starts. */
  startOffset: number;
  /** 0-based exclusive raw character offset in `rawHeader` where the self-type path ends (before `<typeArgs>` and `where`). */
  endOffset: number;
}

/** Locate the exact raw self-type path span `[startOffset, endOffset)` inside
 *  an inherent `impl` header (`impl [generics] SelfPath [typeArgs] [where ...]`)
 *  targeting `typeName`, preserving raw offsets while skipping `//` and `/* *\/`
 *  comments. Returns `undefined` for trait impls (`impl Trait for Type`),
 *  unrelated structs, and wrapper types (`impl Wrapper<TypeName>`). */
export function findRustInherentImplSelfTypeSpan(rawHeader: string, typeName: string): RustSelfTypeSpan | undefined {
  let pos = skipRustHeaderTrivia(rawHeader, 0);
  for (;;) {
    const tok = readRustHeaderIdent(rawHeader, pos);
    if (tok === undefined) {
      return undefined;
    }
    if (tok.word === "unsafe" || tok.word === "default") {
      pos = skipRustHeaderTrivia(rawHeader, tok.end);
      continue;
    }
    if (tok.word !== "impl") {
      return undefined;
    }
    pos = skipRustHeaderTrivia(rawHeader, tok.end);
    break;
  }

  // Skip impl-level generic binder (`impl<T: Clone> ...`).
  if (rawHeader[pos] === "<") {
    const afterGen = skipRustAngleExpr(rawHeader, pos);
    if (afterGen <= pos || afterGen > rawHeader.length) {
      return undefined;
    }
    pos = skipRustHeaderTrivia(rawHeader, afterGen);
  }

  // Scan top-level header tokens after impl generics to reject trait-impl `for`
  // and locate any trailing `where` clause without shifting raw offsets.
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let whereOffset = -1;
  for (let i = pos; i < rawHeader.length; ) {
    const ch = rawHeader[i];
    const next = rawHeader[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = rawHeader.indexOf("\n", i + 2);
      i = nl < 0 ? rawHeader.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipRustBlockComment(rawHeader, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawStringAt(rawHeader, i);
      if (rawEnd >= 0) {
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(rawHeader, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(rawHeader.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
    else if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0 && rawHeader[i - 1] !== "-" && rawHeader[i - 1] !== "=") angle -= 1;
    else if (angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
      const wordTok = readRustHeaderIdent(rawHeader, i);
      if (wordTok !== undefined) {
        if (wordTok.word === "for") {
          return undefined;
        }
        if (wordTok.word === "where") {
          whereOffset = wordTok.start;
          break;
        }
        i = wordTok.end;
        continue;
      }
    }
    i += 1;
  }

  const selfEndBound = whereOffset >= 0 ? whereOffset : rawHeader.length;
  pos = skipRustHeaderTrivia(rawHeader, pos);
  if (pos >= selfEndBound) {
    return undefined;
  }

  const pathStart = pos;
  if (pos + 1 < selfEndBound && rawHeader[pos] === ":" && rawHeader[pos + 1] === ":") {
    pos = skipRustHeaderTrivia(rawHeader, pos + 2);
  }
  const firstSeg = readRustHeaderIdent(rawHeader, pos);
  if (firstSeg === undefined || firstSeg.end > selfEndBound) {
    return undefined;
  }
  let lastIdent = firstSeg.word;
  let pathEnd = firstSeg.end;
  pos = firstSeg.end;

  for (;;) {
    const next = skipRustHeaderTrivia(rawHeader, pos);
    if (next + 1 < selfEndBound && rawHeader[next] === ":" && rawHeader[next + 1] === ":") {
      const segPos = skipRustHeaderTrivia(rawHeader, next + 2);
      const seg = readRustHeaderIdent(rawHeader, segPos);
      if (seg === undefined || seg.end > selfEndBound) {
        return undefined;
      }
      lastIdent = seg.word;
      pathEnd = seg.end;
      pos = seg.end;
      continue;
    }
    pos = next;
    break;
  }

  if (pos < selfEndBound) {
    if (rawHeader[pos] !== "<") {
      return undefined;
    }
    const afterArgs = skipRustAngleExpr(rawHeader, pos);
    if (afterArgs > selfEndBound) {
      return undefined;
    }
    const afterTail = skipRustHeaderTrivia(rawHeader, afterArgs);
    if (afterTail < selfEndBound) {
      return undefined;
    }
  }

  if (lastIdent !== typeName) {
    return undefined;
  }
  return { startOffset: pathStart, endOffset: pathEnd };
}

/** True iff `rawHeader` (text from `impl` up to `{`) is an inherent `impl`
 *  targeting `typeName` — excluding trait impls (`impl Trait for TypeName`),
 *  unrelated structs, and wrapper types (`impl Wrapper<TypeName>`). */
export function isRustInherentImplForType(rawHeader: string, typeName: string): boolean {
  return findRustInherentImplSelfTypeSpan(rawHeader, typeName) !== undefined;
}

function compactRustFnSignature(rawSig: string): string {
  const cleaned = stripRustCommentsText(rawSig).replace(/\s+/g, " ").trim();
  const normalizedVis = cleaned.replace(/^pub\s*\(\s*([^)]+?)\s*\)/, (_, inner: string) =>
    `pub(${inner.replace(/\s*::\s*/g, "::").replace(/\s+/g, " ").trim()})`,
  );
  return normalizedVis
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/,\s*\)/g, ")")
    .replace(/\s+,/g, ",")
    .trim();
}

function extractDirectRustImplMethods(bodyText: string, implCfgs: readonly string[]): RustMethodEntry[] {
  const entries: RustMethodEntry[] = [];
  let pendingCfgs: string[] = [];
  let declStart = -1;
  let atItemStart = true;
  let allowPubVis = false;
  let i = 0;

  while (i < bodyText.length) {
    const ch = bodyText[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const next = bodyText[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = bodyText.indexOf("\n", i + 2);
      i = nl < 0 ? bodyText.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipRustBlockComment(bodyText, i);
      continue;
    }
    if (ch === "#") {
      if (next === "[") {
        const end = skipRustAttrBrackets(bodyText, i + 1);
        if (end > i) {
          const rawAttr = bodyText.slice(i, end);
          if (isRustCfgAttrText(rawAttr)) {
            pendingCfgs.push(normalizeRustCfgAttrText(rawAttr));
          }
          allowPubVis = false;
          i = end;
          continue;
        }
      }
      if (next === "!" && bodyText[i + 2] === "[") {
        const end = skipRustAttrBrackets(bodyText, i + 2);
        if (end > i) {
          pendingCfgs = [];
          declStart = -1;
          allowPubVis = false;
          i = end;
          continue;
        }
      }
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawStringAt(bodyText, i);
      if (rawEnd >= 0) {
        allowPubVis = false;
        atItemStart = false;
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      allowPubVis = false;
      atItemStart = false;
      i = skipRustString(bodyText, i);
      continue;
    }
    if (ch === "(" && allowPubVis) {
      i = skipRustBalanced(bodyText, i, "(", ")");
      allowPubVis = false;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") {
      i = skipRustBalanced(bodyText, i, ch, ch === "{" ? "}" : ch === "(" ? ")" : "]");
      if (ch === "{") {
        pendingCfgs = [];
        declStart = -1;
        atItemStart = true;
      } else {
        atItemStart = false;
      }
      allowPubVis = false;
      continue;
    }
    if (ch === ";") {
      pendingCfgs = [];
      declStart = -1;
      atItemStart = true;
      allowPubVis = false;
      i += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < bodyText.length && /[A-Za-z0-9_]/.test(bodyText[j])) {
        j += 1;
      }
      const word = bodyText.slice(i, j);
      allowPubVis = false;
      if (atItemStart) {
        if (word === "pub") {
          if (declStart < 0) declStart = i;
          allowPubVis = true;
          i = j;
          continue;
        }
        if (word === "default" || word === "const" || word === "async" || word === "unsafe") {
          if (declStart < 0) declStart = i;
          i = j;
          continue;
        }
        if (word === "extern") {
          if (declStart < 0) declStart = i;
          let k = j;
          while (k < bodyText.length && /\s/.test(bodyText[k])) k += 1;
          if (bodyText[k] === '"') {
            k = skipRustString(bodyText, k);
          }
          i = k;
          continue;
        }
        if (word === "fn") {
          const sigStart = declStart >= 0 ? declStart : i;
          let k = j;
          while (k < bodyText.length) {
            const c = bodyText[k];
            const n = bodyText[k + 1] ?? "";
            if (c === "/" && n === "/") {
              const nl = bodyText.indexOf("\n", k + 2);
              k = nl < 0 ? bodyText.length : nl + 1;
              continue;
            }
            if (c === "/" && n === "*") {
              k = skipRustBlockComment(bodyText, k);
              continue;
            }
            if (c === "r" || c === "b" || c === "c") {
              const rawEnd = skipRustRawStringAt(bodyText, k);
              if (rawEnd >= 0) {
                k = rawEnd;
                continue;
              }
            }
            if (c === '"') {
              k = skipRustString(bodyText, k);
              continue;
            }
            if (c === "'") {
              const m = RUST_CHAR_LIT_RE.exec(bodyText.slice(k, k + 16));
              if (m !== null) {
                k += m[0].length;
                continue;
              }
            }
            if (c === "(") {
              k = skipRustBalanced(bodyText, k, "(", ")");
              continue;
            }
            if (c === "[") {
              k = skipRustBalanced(bodyText, k, "[", "]");
              continue;
            }
            if (c === "<") {
              k = skipRustAngleExpr(bodyText, k);
              continue;
            }
            if (c === "{" || c === ";") {
              break;
            }
            k += 1;
          }
          const sigText = compactRustFnSignature(bodyText.slice(sigStart, k));
          if (sigText.length > 0) {
            const cfgs: string[] = [];
            for (const c of [...implCfgs, ...pendingCfgs]) {
              if (!cfgs.includes(c)) {
                cfgs.push(c);
              }
            }
            entries.push({ baseSig: sigText, cfgs });
          }
          if (bodyText[k] === "{") {
            i = skipRustBalanced(bodyText, k, "{", "}");
          } else {
            i = Math.min(bodyText.length, k + 1);
          }
          pendingCfgs = [];
          declStart = -1;
          atItemStart = true;
          continue;
        }
        // Any other item (`type`, `const X = ...`, macro call, etc.): clear pending.
        pendingCfgs = [];
        declStart = -1;
        atItemStart = false;
      }
      i = j;
      continue;
    }
    allowPubVis = false;
    atItemStart = false;
    i += 1;
  }
  return entries;
}

function buildShapeLineStarts(src: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function shapeOffsetToLineCol(lineStarts: readonly number[], offset: number): { line: number; character: number } {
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
  return { line: lo, character: offset - lineStarts[lo] };
}

function isCursorInHalfOpenSpan(
  cursor: { line: number; character: number },
  start: { line: number; character: number },
  endExcl: { line: number; character: number },
): boolean {
  const geStart =
    cursor.line > start.line || (cursor.line === start.line && cursor.character >= start.character);
  const ltEnd =
    cursor.line < endExcl.line || (cursor.line === endExcl.line && cursor.character < endExcl.character);
  return geStart && ltEnd;
}

/** Extract method signatures from same-file or sibling-module inherent
 *  `impl [generics] TypeName [generics] [where ...] { ... }` blocks, preserving
 *  exact visibility prefixes and leading `#[cfg(...)]` attributes while
 *  excluding trait impls (`impl Trait for TypeName`) and unrelated types. */
export function extractRustInherentImplMethodsForType(
  source: string,
  typeName: string,
  matchLines0?: ReadonlySet<number>,
  matchCursors?: ReadonlyArray<{ line: number; character: number }>,
): string[] {
  const src = source.replace(/\r\n/g, "\n");
  const lineStarts = buildShapeLineStarts(src);
  const entries: RustMethodEntry[] = [];
  let line0 = 0;
  let braceDepth = 0;
  const pendingCfgsByDepth = new Map<number, string[]>();
  const atItemStartByDepth = new Map<number, boolean>();
  const modStack: Array<{ depth: number; cfgs: string[] }> = [];
  let allowPubVis = false;
  let pendingBlock:
    | { kind: "impl" | "mod"; depth: number; startOffset: number; startLine0: number; cfgs: string[] }
    | undefined;

  const isAtItemStart = (): boolean => atItemStartByDepth.get(braceDepth) ?? true;
  const currentModCfgs = (): string[] => modStack.flatMap((m) => m.cfgs);
  const advanceLines = (from: number, to: number): void => {
    for (let k = from; k < to; k++) {
      if (src[k] === "\n") {
        line0 += 1;
      }
    }
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\n") {
      line0 += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const next = src[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      line0 += 1;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = skipRustBlockComment(src, i);
      advanceLines(i, end);
      i = end;
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const rawEnd = skipRustRawStringAt(src, i);
      if (rawEnd >= 0) {
        allowPubVis = false;
        advanceLines(i, rawEnd);
        i = rawEnd;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(src, i);
      allowPubVis = false;
      advanceLines(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(src.slice(i, i + 16));
      if (m !== null) {
        allowPubVis = false;
        i += m[0].length;
        continue;
      }
    }
    if (ch === "#") {
      if (next === "[") {
        const end = skipRustAttrBrackets(src, i + 1);
        if (end > i) {
          const rawAttr = src.slice(i, end);
          if (isRustCfgAttrText(rawAttr)) {
            const list = pendingCfgsByDepth.get(braceDepth) ?? [];
            list.push(normalizeRustCfgAttrText(rawAttr));
            pendingCfgsByDepth.set(braceDepth, list);
          }
          allowPubVis = false;
          advanceLines(i, end);
          i = end;
          continue;
        }
      }
      if (next === "!" && src[i + 2] === "[") {
        const end = skipRustAttrBrackets(src, i + 2);
        if (end > i) {
          pendingCfgsByDepth.delete(braceDepth);
          allowPubVis = false;
          advanceLines(i, end);
          i = end;
          continue;
        }
      }
    }
    if (ch === "(" && allowPubVis && pendingBlock === undefined) {
      const end = skipRustBalanced(src, i, "(", ")");
      allowPubVis = false;
      advanceLines(i, end);
      i = end;
      continue;
    }
    if ((ch === "(" || ch === "[") && pendingBlock !== undefined && pendingBlock.depth === braceDepth) {
      const end = skipRustBalanced(src, i, ch, ch === "(" ? ")" : "]");
      allowPubVis = false;
      advanceLines(i, end);
      i = end;
      continue;
    }
    if (ch === "<" && pendingBlock !== undefined && pendingBlock.depth === braceDepth) {
      const end = skipRustAngleExpr(src, i);
      allowPubVis = false;
      advanceLines(i, end);
      i = end;
      continue;
    }
    if (ch === "{") {
      allowPubVis = false;
      if (pendingBlock !== undefined && pendingBlock.depth === braceDepth) {
        const blk = pendingBlock;
        pendingBlock = undefined;
        pendingCfgsByDepth.delete(braceDepth);
        if (blk.kind === "mod") {
          modStack.push({ depth: braceDepth, cfgs: blk.cfgs });
          atItemStartByDepth.set(braceDepth, false);
          braceDepth += 1;
          atItemStartByDepth.set(braceDepth, true);
          i += 1;
          continue;
        }
        const closeEnd = skipRustBalanced(src, i, "{", "}");
        const headerText = src.slice(blk.startOffset, i);
        const selfSpan = findRustInherentImplSelfTypeSpan(headerText, typeName);
        let targetMatches = false;
        if (selfSpan !== undefined) {
          const selfStart = shapeOffsetToLineCol(lineStarts, blk.startOffset + selfSpan.startOffset);
          const selfEndExcl = shapeOffsetToLineCol(lineStarts, blk.startOffset + selfSpan.endOffset);
          const selfEndIncl = shapeOffsetToLineCol(
            lineStarts,
            blk.startOffset + Math.max(selfSpan.startOffset, selfSpan.endOffset - 1),
          );
          if (matchCursors !== undefined) {
            targetMatches = matchCursors.some((c) => isCursorInHalfOpenSpan(c, selfStart, selfEndExcl));
          } else if (matchLines0 !== undefined) {
            for (const refLine of matchLines0) {
              if (refLine >= selfStart.line && refLine <= selfEndIncl.line) {
                targetMatches = true;
                break;
              }
            }
          } else {
            targetMatches = true;
          }
        }
        if (targetMatches && closeEnd > i + 1) {
          const implCfgs = [...currentModCfgs(), ...blk.cfgs];
          const bodySlice = src.slice(i + 1, src[closeEnd - 1] === "}" ? closeEnd - 1 : closeEnd);
          entries.push(...extractDirectRustImplMethods(bodySlice, implCfgs));
        }
        advanceLines(i, closeEnd);
        i = closeEnd;
        atItemStartByDepth.set(braceDepth, true);
        continue;
      }
      // Non-mod, non-impl block (`fn`, `struct`, `enum`, `trait`, macro): skip whole body.
      const closeEnd = skipRustBalanced(src, i, "{", "}");
      pendingCfgsByDepth.delete(braceDepth);
      advanceLines(i, closeEnd);
      i = closeEnd;
      atItemStartByDepth.set(braceDepth, true);
      continue;
    }
    if (ch === "}") {
      allowPubVis = false;
      atItemStartByDepth.delete(braceDepth);
      braceDepth = Math.max(0, braceDepth - 1);
      while (modStack.length > 0 && modStack[modStack.length - 1].depth >= braceDepth) {
        modStack.pop();
      }
      if (pendingBlock !== undefined && pendingBlock.depth >= braceDepth) {
        pendingBlock = undefined;
      }
      pendingCfgsByDepth.delete(braceDepth);
      atItemStartByDepth.set(braceDepth, true);
      i += 1;
      continue;
    }
    if (ch === ";") {
      allowPubVis = false;
      if (pendingBlock !== undefined && pendingBlock.depth === braceDepth) {
        pendingBlock = undefined;
      }
      pendingCfgsByDepth.delete(braceDepth);
      atItemStartByDepth.set(braceDepth, true);
      i += 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) {
        j += 1;
      }
      const word = src.slice(i, j);
      allowPubVis = false;
      if (pendingBlock === undefined) {
        if (isAtItemStart()) {
          if (word === "impl" || word === "mod") {
            const pending = pendingCfgsByDepth.get(braceDepth) ?? [];
            pendingCfgsByDepth.delete(braceDepth);
            pendingBlock = {
              kind: word === "impl" ? "impl" : "mod",
              depth: braceDepth,
              startOffset: i,
              startLine0: line0,
              cfgs: pending,
            };
            atItemStartByDepth.set(braceDepth, false);
          } else if (word === "pub") {
            allowPubVis = true;
          } else if (word !== "unsafe" && word !== "default") {
            pendingCfgsByDepth.delete(braceDepth);
            atItemStartByDepth.set(braceDepth, false);
          }
        } else {
          pendingCfgsByDepth.delete(braceDepth);
        }
      }
      i = j;
      continue;
    }
    allowPubVis = false;
    if (pendingBlock === undefined) {
      pendingCfgsByDepth.delete(braceDepth);
      atItemStartByDepth.set(braceDepth, false);
    }
    i += 1;
  }

  return dedupeRustMethodEntries(entries);
}

async function collectRustCrossModuleInherentMethods(
  extractor: SurfaceExtractor,
  cursor: SourceCursor,
  walkRootName: string,
  definedInFile: string,
  rootSignature: string | undefined,
  projectRoot: string | undefined,
  fileLineCache: Map<string, string[] | undefined>,
): Promise<string[]> {
  if (typeof extractor.references !== "function") {
    return [];
  }
  const defLines = readLinesCached(definedInFile, fileLineCache);
  const declLineText = defLines?.[cursor.line] ?? "";
  const isDataType =
    /\b(?:struct|enum|union)\b/.test(rootSignature ?? "") || /\b(?:struct|enum|union)\b/.test(declLineText);
  if (!isDataType) {
    return [];
  }

  const identCursor = narrowRustIdentifierCursor(
    cursor.uri,
    cursor.line,
    cursor.character,
    cursor.line + 2,
    walkRootName,
    fileLineCache,
  );
  let refs;
  try {
    refs = await extractor.references(identCursor, { includeDeclaration: false, maxResults: 200 });
  } catch {
    return [];
  }
  if (refs.length === 0) {
    return [];
  }

  const workspaceRoot = projectRoot !== undefined ? canonicalRoot(projectRoot) : undefined;
  const fallbackRoot = workspaceRoot ?? path.dirname(definedInFile);
  const defCrateRoot = canonicalRoot(rustCrateRootFor(definedInFile, fallbackRoot));
  const relBase = workspaceRoot ?? defCrateRoot;

  const cursorsByFile = new Map<string, Array<{ line: number; character: number }>>();
  for (const ref of refs) {
    if (!ref.uri.startsWith("file:")) {
      continue;
    }
    let refFile: string;
    try {
      refFile = canonicalRoot(fileURLToPath(ref.uri));
    } catch {
      continue;
    }
    if (refFile === definedInFile || !refFile.endsWith(".rs")) {
      continue;
    }
    if (workspaceRoot !== undefined && !isInsideWorkspace(refFile, workspaceRoot)) {
      continue;
    }
    if (canonicalRoot(rustCrateRootFor(refFile, fallbackRoot)) !== defCrateRoot) {
      continue;
    }
    let list = cursorsByFile.get(refFile);
    if (list === undefined) {
      list = [];
      cursorsByFile.set(refFile, list);
    }
    list.push({ line: ref.line, character: ref.character });
  }
  if (cursorsByFile.size === 0) {
    return [];
  }

  const candidates = [...cursorsByFile.entries()]
    .map(([file, cursors]) => {
      const rawRel = path.relative(relBase, file);
      const relPath =
        rawRel.length > 0 && !rawRel.startsWith("..") && !path.isAbsolute(rawRel)
          ? rawRel.split(path.sep).join("/")
          : path.basename(file);
      return { file, relPath, cursors };
    })
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
    .slice(0, MAX_CROSS_MODULE_IMPL_FILES);

  const out: string[] = [];
  for (const candidate of candidates) {
    const src = readText(candidate.file);
    if (src === undefined) {
      continue;
    }
    const methods = extractRustInherentImplMethodsForType(src, walkRootName, undefined, candidate.cursors);
    if (methods.length === 0) {
      continue;
    }
    out.push(`// in ${candidate.relPath}`);
    out.push(...methods);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rust `#[derive(...)]` preservation (pure helpers)
// ---------------------------------------------------------------------------

const RUST_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

function skipRustRawString(src: string, start: number): number {
  const prev = start > 0 ? src[start - 1] : "";
  const prevPrev = start > 1 ? src[start - 2] : "";
  const validStart =
    !/[A-Za-z0-9_]/.test(prev) || ((prev === "b" || prev === "c") && !/[A-Za-z0-9_]/.test(prevPrev));
  if (!validStart || src[start] !== "r") {
    return -1;
  }
  let k = start + 1;
  while (k < src.length && src[k] === "#") {
    k += 1;
  }
  if (src[k] !== '"') {
    return -1;
  }
  const hashes = k - (start + 1);
  let i = k + 1;
  while (i < src.length) {
    if (src[i] === '"') {
      let matched = true;
      for (let h = 1; h <= hashes; h++) {
        if (src[i + h] !== "#") {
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
  return src.length;
}

function skipRustString(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === '"') {
      return i + 1;
    }
    i += 1;
  }
  return src.length;
}

function skipRustBlockComment(src: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < src.length && depth > 0) {
    if (src[i] === "/" && src[i + 1] === "*") {
      depth += 1;
      i += 2;
    } else if (src[i] === "*" && src[i + 1] === "/") {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return i;
}

/** Advance past a Rust attribute opening at `openBracket` (`[`). Returns the
 *  index immediately after the matching `]`, or -1 when unbalanced. */
function skipRustAttrBrackets(src: string, openBracket: number): number {
  let depth = 1;
  let i = openBracket + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    const next = src[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipRustBlockComment(src, i);
      continue;
    }
    if (ch === "r") {
      const endRaw = skipRustRawString(src, i);
      if (endRaw >= 0) {
        i = endRaw;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(src, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(src.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
    }
    i += 1;
  }
  return depth === 0 ? i : -1;
}

function dedentRustAttr(raw: string, leadIndent: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (leadIndent.length === 0 || !normalized.includes("\n")) {
    return normalized;
  }
  const lines = normalized.split("\n");
  return lines
    .map((line, idx) => (idx > 0 && line.startsWith(leadIndent) ? line.slice(leadIndent.length) : line))
    .join("\n");
}

/** Scan `source` forward through 0-based `declLine0` and return the contiguous
 *  outer `#[derive(...)]` attributes attached to the declaration at `declLine0`
 *  (preserving multi-line derives and traversing interspersed `///`/`//`/`/*`
 *  comments and `#[allow(...)]`/`#[cfg(...)]`/`#[doc = ...]` attributes, while
 *  resetting across blank lines, inner attributes `#![...]`, and code tokens). */
export function extractRustDerivesAbove(source: string, declLine0: number): string[] {
  const normalized = source.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (declLine0 < 0 || declLine0 >= lines.length) {
    return [];
  }
  let declLineStart = 0;
  for (let l = 0; l < declLine0; l++) {
    declLineStart += lines[l].length + 1;
  }
  const declLineEnd = declLineStart + lines[declLine0].length;

  let pendingDerives: string[] = [];
  let sawNonWsOnLine = false;
  let lineStart = 0;
  let i = 0;

  while (i < declLineEnd) {
    const ch = normalized[i];
    if (ch === "\n") {
      if (!sawNonWsOnLine) {
        pendingDerives = [];
      }
      sawNonWsOnLine = false;
      i += 1;
      lineStart = i;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }
    const next = normalized[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      sawNonWsOnLine = true;
      const nl = normalized.indexOf("\n", i);
      i = nl < 0 || nl > declLineEnd ? declLineEnd : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      sawNonWsOnLine = true;
      i = skipRustBlockComment(normalized, i);
      const lastNl = normalized.lastIndexOf("\n", i - 1);
      if (lastNl >= lineStart) {
        lineStart = lastNl + 1;
      }
      continue;
    }
    if (ch === "#" && next === "[" ) {
      const before = normalized.slice(lineStart, i);
      const leadIndent = /^[ \t]*$/.test(before) ? before : "";
      const attrEnd = skipRustAttrBrackets(normalized, i + 1);
      if (attrEnd < 0) {
        return [];
      }
      const rawAttr = normalized.slice(i, attrEnd);
      if (/^#\[\s*derive\s*\(/.test(rawAttr)) {
        pendingDerives.push(dedentRustAttr(rawAttr, leadIndent));
      }
      sawNonWsOnLine = true;
      i = attrEnd;
      const lastNl = normalized.lastIndexOf("\n", i - 1);
      if (lastNl >= lineStart) {
        lineStart = lastNl + 1;
      }
      continue;
    }
    if (ch === "#" && next === "!" && normalized[i + 2] === "[") {
      const attrEnd = skipRustAttrBrackets(normalized, i + 2);
      pendingDerives = [];
      sawNonWsOnLine = true;
      if (attrEnd < 0) {
        return [];
      }
      i = attrEnd;
      const lastNl = normalized.lastIndexOf("\n", i - 1);
      if (lastNl >= lineStart) {
        lineStart = lastNl + 1;
      }
      continue;
    }
    if (i >= declLineStart) {
      break;
    }
    if (ch === "r") {
      const endRaw = skipRustRawString(normalized, i);
      if (endRaw >= 0) {
        pendingDerives = [];
        sawNonWsOnLine = true;
        i = endRaw;
        const lastNl = normalized.lastIndexOf("\n", i - 1);
        if (lastNl >= lineStart) {
          lineStart = lastNl + 1;
        }
        continue;
      }
    }
    if (ch === '"') {
      pendingDerives = [];
      sawNonWsOnLine = true;
      i = skipRustString(normalized, i);
      const lastNl = normalized.lastIndexOf("\n", i - 1);
      if (lastNl >= lineStart) {
        lineStart = lastNl + 1;
      }
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(normalized.slice(i, i + 16));
      if (m !== null) {
        pendingDerives = [];
        sawNonWsOnLine = true;
        i += m[0].length;
        continue;
      }
    }
    pendingDerives = [];
    sawNonWsOnLine = true;
    i += 1;
  }

  return pendingDerives;
}

/** Prepend `#[derive(...)]` attributes immediately above a Rust `struct`/`enum`
 *  definition unless `def` already carries a `#[derive(` header. Traverses
 *  leading non-derive attributes (e.g. `#[non_exhaustive]`, `#[repr(C)]`). */
export function prependRustDerives(def: string, derives: readonly string[]): string {
  if (derives.length === 0) {
    return def;
  }
  let rest = def.trimStart();
  while (rest.startsWith("#[")) {
    if (/^#\[\s*derive\s*\(/.test(rest)) {
      return def;
    }
    const end = skipRustAttrBrackets(rest, 1);
    if (end < 0) {
      return def;
    }
    rest = rest.slice(end).trimStart();
  }
  if (!/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:struct|enum)\b/.test(rest)) {
    return def;
  }
  return `${derives.join("\n")}\n${def}`;
}

// ---------------------------------------------------------------------------
// Go `const` enum variants & exported-first method priority (pure helpers)
// ---------------------------------------------------------------------------

const GO_NON_SCALAR_RHS = new Set(["struct", "interface", "func", "map", "chan", "any"]);

/** Return the declared type name when `def` is a single-line Go named scalar
 *  type (`type Mode int`, `type CompressionType uint32`, `type Kind string`). */
export function isGoScalarTypeDef(def: string): string | undefined {
  const trimmed = def.trim();
  if (trimmed.includes("\n")) {
    return undefined;
  }
  const m = /^type\s+([\p{L}_][\p{L}\p{Nd}_]*)\s+(?:=\s*)?([\p{L}_][\p{L}\p{Nd}_.]*)\s*$/u.exec(trimmed);
  if (m === null || GO_NON_SCALAR_RHS.has(m[2])) {
    return undefined;
  }
  return m[1];
}

interface GoScanState {
  raw: boolean;
  block: boolean;
}

/** Single-pass Go line scanner: strips `//` and `/* ... *\/` comments while
 *  preserving string/rune/raw-string literals and computing top-level `{`/`}`
 *  brace delta outside comments and quotes. */
function scanGoLine(line: string, state: GoScanState): { cleaned: string; braceDelta: number } {
  const out: string[] = [];
  let braceDelta = 0;
  let i = 0;
  while (i < line.length) {
    if (state.block) {
      const end = line.indexOf("*/", i);
      if (end < 0) {
        break;
      }
      state.block = false;
      out.push(" ");
      i = end + 2;
      continue;
    }
    if (state.raw) {
      const end = line.indexOf("`", i);
      if (end < 0) {
        out.push(line.slice(i));
        break;
      }
      out.push(line.slice(i, end + 1));
      state.raw = false;
      i = end + 1;
      continue;
    }
    const ch = line[i];
    const next = line[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      break;
    }
    if (ch === "/" && next === "*") {
      state.block = true;
      out.push(" ");
      i += 2;
      continue;
    }
    if (ch === "`") {
      state.raw = true;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(ch);
      i += 1;
      while (i < line.length) {
        if (line[i] === "\\" && i + 1 < line.length) {
          out.push(line[i], line[i + 1]);
          i += 2;
          continue;
        }
        out.push(line[i]);
        if (line[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "{") {
      braceDelta += 1;
    } else if (ch === "}") {
      braceDelta -= 1;
    }
    out.push(ch);
    i += 1;
  }
  return { cleaned: out.join(""), braceDelta };
}

function splitGoTopLevelSemicolons(text: string): string[] {
  const parts: string[] = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== undefined) {
      if (ch === "\\" && quote !== "`") {
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
    else if (ch === ";" && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

const GO_CONTINUATION_TAIL_RE = /(?:<<|>>|&\^|&&|\|\||==|!=|<=|>=|[|&^+\-*/%<>=,])$/;

interface GoDelimState {
  paren: number;
  bracket: number;
  brace: number;
  unmatchedCloseParen: number;
}

/** Scan delimiter depths outside string/rune/raw-string literals. Records the
 *  first `)` that would drop `paren` below 0 (closing an enclosing `const (...)`
 *  block) while leaving expression-local `(...)` balanced. */
function scanGoDelimState(text: string): GoDelimState {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== undefined) {
      if (ch === "\\" && quote !== "`") {
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      paren += 1;
    } else if (ch === ")") {
      if (paren === 0) {
        return { paren, bracket, brace, unmatchedCloseParen: i };
      }
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (ch === "{") {
      brace += 1;
    } else if (ch === "}" && brace > 0) {
      brace -= 1;
    }
  }
  return { paren, bracket, brace, unmatchedCloseParen: -1 };
}

function joinGoContinuationLine(
  prev: string,
  nextLine: string,
  wasInsideRaw: boolean,
  endsInsideRaw: boolean,
): string {
  if (wasInsideRaw) {
    return `${prev}\n${nextLine}`;
  }
  const piece = endsInsideRaw ? nextLine.trimStart() : nextLine.trim();
  if (piece.length === 0) {
    return prev;
  }
  const prevTrimmed = prev.trimEnd();
  if (
    prevTrimmed.length === 0 ||
    prevTrimmed.endsWith("(") ||
    prevTrimmed.endsWith("[") ||
    piece.startsWith(")") ||
    piece.startsWith("]") ||
    piece.startsWith(",")
  ) {
    return `${prevTrimmed}${piece}`;
  }
  return `${prevTrimmed} ${piece}`;
}

function isGoConstSpecIncomplete(text: string, rawOpen: boolean, singleConst: boolean): boolean {
  if (rawOpen) {
    return true;
  }
  const delim = scanGoDelimState(text);
  if (!singleConst && delim.unmatchedCloseParen >= 0) {
    return false;
  }
  if (delim.paren > 0 || delim.bracket > 0 || delim.brace > 0) {
    return true;
  }
  return GO_CONTINUATION_TAIL_RE.test(text.trimEnd());
}

function findGoTopLevelAssign(spec: string): number {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote: string | undefined;
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i];
    if (quote !== undefined) {
      if (ch === "\\" && quote !== "`") {
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}" && brace > 0) brace -= 1;
    else if (ch === "=" && paren === 0 && bracket === 0 && brace === 0) {
      const prev = spec[i - 1] ?? "";
      const next = spec[i + 1] ?? "";
      if (prev !== "=" && prev !== "!" && prev !== "<" && prev !== ">" && prev !== ":" && next !== "=") {
        return i;
      }
    }
  }
  return -1;
}

function goSpecHasNamedIdent(spec: string): boolean {
  const eq = findGoTopLevelAssign(spec);
  const lhs = (eq >= 0 ? spec.slice(0, eq) : spec).trim();
  const typed =
    /^([\p{L}_][\p{L}\p{Nd}_]*(?:\s*,\s*[\p{L}_][\p{L}\p{Nd}_]*)*)\s+[\p{L}_][\p{L}\p{Nd}_.]*$/u.exec(lhs);
  const identList = typed ? typed[1] : lhs;
  return identList
    .split(",")
    .map((s) => s.trim())
    .some((id) => id.length > 0 && id !== "_");
}

/** Parse package-level Go `const` declarations in `source` and return every
 *  spec typed as `typeName` (handling single `const`, grouped `const (...)`,
 *  leading block comments, inline semicolons, multi-line raw backtick strings,
 *  multi-line parenthesized and binary-operator expressions, explicit type
 *  annotations, direct `TypeName(...)` conversions, and Go's `iota`/untyped
 *  continuation inheritance without leaking unrelated consts). */
export function extractGoConstSpecsForType(source: string, typeName: string): string[] {
  const out: string[] = [];
  const state: GoScanState = { raw: false, block: false };
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const escapedType = typeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const convRe = new RegExp(`^${escapedType}\\s*\\(`);
  const identListRe = /^[\p{L}_][\p{L}\p{Nd}_]*(?:\s*,\s*[\p{L}_][\p{L}\p{Nd}_]*)*$/u;

  let braceDepth = 0;
  let inConstBlock = false;
  let inheritedType: string | undefined;
  let pendingSpec: { text: string; singleConst: boolean } | undefined;

  const evalSpec = (rawSpec: string): void => {
    const spec = rawSpec.trim();
    if (spec.length === 0) {
      return;
    }
    const eq = findGoTopLevelAssign(spec);
    if (eq >= 0) {
      const lhs = spec.slice(0, eq).trim();
      const rhs = spec.slice(eq + 1).trim();
      const typed =
        /^([\p{L}_][\p{L}\p{Nd}_]*(?:\s*,\s*[\p{L}_][\p{L}\p{Nd}_]*)*)\s+([\p{L}_][\p{L}\p{Nd}_.]*)$/u.exec(
          lhs,
        );
      if (typed !== null) {
        inheritedType = typed[2];
        if (inheritedType === typeName) {
          out.push(spec);
        }
      } else if (identListRe.test(lhs) && convRe.test(rhs)) {
        inheritedType = typeName;
        out.push(spec);
      } else {
        inheritedType = undefined;
      }
      return;
    }
    if (identListRe.test(spec) && inheritedType === typeName) {
      out.push(spec);
    }
  };

  const evalBlockContent = (content: string): void => {
    const closeIdx = scanGoDelimState(content).unmatchedCloseParen;
    if (closeIdx >= 0) {
      const beforeClose = content.slice(0, closeIdx).trim();
      if (beforeClose.length > 0) {
        for (const piece of splitGoTopLevelSemicolons(beforeClose)) {
          evalSpec(piece);
        }
      }
      inConstBlock = false;
      inheritedType = undefined;
      return;
    }
    for (const piece of splitGoTopLevelSemicolons(content)) {
      evalSpec(piece);
    }
  };

  const dispatchComplete = (text: string, singleConst: boolean): void => {
    if (singleConst) {
      evalSpec(text);
      inheritedType = undefined;
    } else {
      evalBlockContent(text);
    }
  };

  for (const rawLine of lines) {
    const wasRaw = state.raw;
    const { cleaned, braceDelta } = scanGoLine(rawLine, state);
    const entryBraceDepth = braceDepth;
    braceDepth = Math.max(0, braceDepth + braceDelta);

    if (pendingSpec !== undefined) {
      pendingSpec.text = joinGoContinuationLine(pendingSpec.text, cleaned, wasRaw, state.raw);
      if (!isGoConstSpecIncomplete(pendingSpec.text, state.raw, pendingSpec.singleConst)) {
        const done = pendingSpec;
        pendingSpec = undefined;
        dispatchComplete(done.text, done.singleConst);
      }
      continue;
    }

    if (wasRaw) {
      // Continuation of a raw backtick string outside any `const` spec.
      continue;
    }

    const trimmed = state.raw ? cleaned.trimStart() : cleaned.trim();
    if (!inConstBlock) {
      // Package-level `const` declarations live at brace depth 0 (never inside
      // function/method bodies), allowing leading `/* ... */` block comments.
      if (entryBraceDepth !== 0 || !/^const(?:\s|\()/.test(trimmed)) {
        continue;
      }
      const openBlock = /^const\s*\(([\s\S]*)$/.exec(trimmed);
      if (openBlock !== null) {
        inConstBlock = true;
        inheritedType = undefined;
        const afterOpen = state.raw ? openBlock[1].trimStart() : openBlock[1].trim();
        if (afterOpen.length === 0) {
          continue;
        }
        if (isGoConstSpecIncomplete(afterOpen, state.raw, false)) {
          pendingSpec = { text: afterOpen, singleConst: false };
        } else {
          evalBlockContent(afterOpen);
        }
        continue;
      }
      const single = /^const\s+([\s\S]+)$/.exec(trimmed);
      if (single !== null) {
        inheritedType = undefined;
        const body = state.raw ? single[1].trimStart() : single[1].trim();
        if (isGoConstSpecIncomplete(body, state.raw, true)) {
          pendingSpec = { text: body, singleConst: true };
        } else {
          dispatchComplete(body, true);
        }
      }
      continue;
    }

    if (trimmed.length === 0) {
      continue;
    }
    if (isGoConstSpecIncomplete(trimmed, state.raw, false)) {
      pendingSpec = { text: trimmed, singleConst: false };
    } else {
      evalBlockContent(trimmed);
    }
  }

  return out.some(goSpecHasNamedIdent) ? out : [];
}

function collectGoPackageConstSpecs(definedIn: string, typeName: string): string[] {
  const declaringText = readText(definedIn);
  if (declaringText === undefined) {
    return [];
  }
  const pkgClause = parseGoPackageClause(declaringText);
  const declaringIsTest = definedIn.endsWith("_test.go");
  const specs = [...extractGoConstSpecsForType(declaringText, typeName)];
  const dir = path.dirname(definedIn);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).sort();
  } catch {
    return specs;
  }
  for (const name of entries) {
    if (!name.endsWith(".go")) {
      continue;
    }
    if (!declaringIsTest && name.endsWith("_test.go")) {
      continue;
    }
    const full = canonicalRoot(path.join(dir, name));
    if (full === definedIn) {
      continue;
    }
    const text = readText(full);
    if (text === undefined) {
      continue;
    }
    if (pkgClause !== undefined && parseGoPackageClause(text) !== pkgClause) {
      continue;
    }
    specs.push(...extractGoConstSpecsForType(text, typeName));
  }
  return specs;
}

/** Append a Go `const (...)` enum block onto `def`, strictly respecting
 *  `maxTotalChars` so a large enum never causes `def` to be dropped atomically. */
export function appendGoConstBlock(def: string, specs: readonly string[], maxTotalChars: number): string {
  if (specs.length === 0) {
    return def;
  }
  const full = `${def}\nconst (\n${specs.map((s) => `\t${s}`).join("\n")}\n)`;
  if (full.length <= maxTotalChars) {
    return full;
  }
  const prefix = `${def}\nconst (\n`;
  const suffix = "\n)";
  const kept: string[] = [];
  let used = prefix.length;
  for (let i = 0; i < specs.length; i++) {
    const line = `\t${specs[i]}`;
    const remaining = specs.length - (i + 1);
    const marker = remaining > 0 ? `\n\t// ... ${remaining} more` : "";
    const add = (kept.length > 0 ? 1 : 0) + line.length;
    if (used + add + marker.length + suffix.length > maxTotalChars) {
      break;
    }
    kept.push(line);
    used += add;
  }
  if (kept.length === 0) {
    return def;
  }
  const omitted = specs.length - kept.length;
  const tail = omitted > 0 ? `\n\t// ... ${omitted} more` : "";
  return `${prefix}${kept.join("\n")}${tail}${suffix}`;
}

/** Partition Go method signatures with exported names (leading uppercase rune)
 *  ahead of unexported methods, preserving relative order inside each partition,
 *  and cap at `cap` (defaults to `MEMBER_CAP`). */
export function prioritizeGoMethods(methods: readonly string[], cap = MEMBER_CAP): string[] {
  const exported: string[] = [];
  const unexported: string[] = [];
  for (const line of methods) {
    const ident = leadingMemberIdent(line);
    if (ident !== undefined && isGoExportedName(ident)) {
      exported.push(line);
    } else {
      unexported.push(line);
    }
  }
  return [...exported, ...unexported].slice(0, Math.max(0, cap));
}

function readLinesCached(filePath: string, cache: Map<string, string[] | undefined>): string[] | undefined {
  if (cache.has(filePath)) {
    return cache.get(filePath);
  }
  const text = readText(filePath);
  const lines = text !== undefined ? text.split("\n") : undefined;
  cache.set(filePath, lines);
  return lines;
}

function identifierAtCursor(cursor: SourceCursor, cache: Map<string, string[] | undefined>): string | undefined {
  let fsPath: string;
  try {
    fsPath = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    return undefined;
  }
  const lines = readLinesCached(fsPath, cache);
  const line = lines?.[cursor.line];
  if (line === undefined) {
    return undefined;
  }
  const isWord = (c: string) => /[A-Za-z0-9_]/.test(c);
  let s = Math.min(Math.max(0, cursor.character), line.length);
  let e = s;
  while (s > 0 && isWord(line[s - 1])) s -= 1;
  while (e < line.length && isWord(line[e])) e += 1;
  const word = line.slice(s, e);
  return word.length > 0 ? word : undefined;
}

function narrowRustDeclLine(
  uri: string,
  startLine: number,
  startChar: number,
  endLine: number,
  name: string | undefined,
  cache: Map<string, string[] | undefined>,
): number {
  if (name !== undefined) {
    const narrowed = narrowRustIdentifierCursor(uri, startLine, startChar, endLine, name, cache);
    if (narrowed.line >= startLine && narrowed.line <= Math.max(startLine, endLine)) {
      let fsPath: string | undefined;
      try {
        fsPath = canonicalRoot(fileURLToPath(uri));
      } catch {
        fsPath = undefined;
      }
      const lineText = fsPath !== undefined ? readLinesCached(fsPath, cache)?.[narrowed.line] : undefined;
      if (lineText !== undefined && /\b(?:struct|enum)\b/.test(lineText)) {
        return narrowed.line;
      }
    }
  }
  let fsPath: string;
  try {
    fsPath = canonicalRoot(fileURLToPath(uri));
  } catch {
    return startLine;
  }
  const lines = readLinesCached(fsPath, cache);
  if (lines === undefined) {
    return startLine;
  }
  const first = Math.max(0, startLine);
  const last = Math.min(lines.length - 1, Math.max(first, endLine));
  for (let l = first; l <= last; l++) {
    if (/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:struct|enum)\s+[A-Za-z_]\w*\b/.test(lines[l])) {
      return l;
    }
  }
  return startLine;
}

/** True when `cursor` already sits directly on a non-alias Go type declaration
 *  (`type Config struct`, grouped `type (\n\tConfig struct`), so `definition()`
 *  would only perform a redundant self-lookup back to the exact same token. */
function isDirectGoTypeDeclAt(
  cursor: SourceCursor,
  typeName: string,
  cache: Map<string, string[] | undefined>,
): boolean {
  let fsPath: string;
  try {
    fsPath = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    return false;
  }
  const lines = readLinesCached(fsPath, cache);
  if (lines === undefined || cursor.line < 0 || cursor.line >= lines.length) {
    return false;
  }
  const line = lines[cursor.line];
  if (line.slice(cursor.character, cursor.character + typeName.length) !== typeName) {
    return false;
  }
  const after = line.slice(cursor.character + typeName.length).trimStart();
  if (after.startsWith("=")) {
    return false;
  }
  const before = line.slice(0, cursor.character).trim();
  return before === "type" || before === "";
}

export async function shapeWithExtractor(
  extractor: SurfaceExtractor & Openable,
  languageId: string,
  params: ShapeParams,
  resolveType?: (name: string) => Promise<TypeResolveResult>,
): Promise<ShapeOutcomeData> {
  let resolved: TypeResolveResult;
  if (resolveType !== undefined) {
    resolved = await resolveType(params.typeName);
  } else if (typeof extractor.resolveTypeCursorByName === "function") {
    const cursor = await extractor.resolveTypeCursorByName(params.typeName);
    resolved = cursor !== undefined ? { status: "ok", cursor } : { status: "not-found" };
  } else {
    return { status: "not-found" };
  }

  if (resolved.status !== "ok") {
    return resolved;
  }
  const cursor = resolved.cursor;
  const walkRootName =
    languageId === "go"
      ? parseGoQualifiedTypeName(params.typeName).bareName
      : languageId === "csharp"
        ? parseCSharpTypeName(params.typeName).leafName
        : params.typeName;
  const fileLineCache = new Map<string, string[] | undefined>();
  const defPosByType = new Map<string, { uri: string; line: number }>();
  defPosByType.set(walkRootName, { uri: cursor.uri, line: cursor.line });
  const cursorKeyOf = (c: SourceCursor) => `${c.uri}\u0000${c.line}\u0000${c.character}`;
  const knownCsDeclCursors = new Map<string, string>();
  if (languageId === "csharp") {
    knownCsDeclCursors.set(cursorKeyOf(cursor), walkRootName);
  }
  const skippedExternalTypes = new Set<string>();

  let pendingModifiers: Map<string, FieldModifier> | undefined;
  let rootDefCursorKey: string | undefined;
  let rootMembers: CompletionMember[] | undefined;
  const hooks = shapeHooksForCli(
    languageId,
    () => {
      const out = pendingModifiers;
      pendingModifiers = undefined;
      return out;
    },
    defPosByType,
    fileLineCache,
  );
  const instrumentedExtractor: SurfaceExtractor = {
    completeMembers: (c, o) => extractor.completeMembers(c, o),
    hoverSurface: (c) => {
      pendingModifiers = undefined;
      return extractor.hoverSurface(c);
    },
    example: (c, prefer) => extractor.example(c, prefer),
    definition: async (c) => {
      if (
        languageId === "go" &&
        c.uri === cursor.uri &&
        c.line === cursor.line &&
        c.character === cursor.character &&
        isDirectGoTypeDeclAt(cursor, walkRootName, fileLineCache)
      ) {
        return {
          uri: cursor.uri,
          range: {
            startLine: cursor.line,
            startCharacter: cursor.character,
            endLine: cursor.line,
            endCharacter: cursor.character + walkRootName.length,
          },
        };
      }
      if (languageId === "csharp") {
        const knownName = knownCsDeclCursors.get(cursorKeyOf(c));
        if (knownName !== undefined) {
          return {
            uri: c.uri,
            range: {
              startLine: c.line,
              startCharacter: c.character,
              endLine: c.line,
              endCharacter: c.character + knownName.length,
            },
          };
        }
      }
      const def = await extractor.definition(c);
      if (def !== undefined && languageId === "csharp") {
        const refIdent = identifierAtCursor(c, fileLineCache);
        if (isNonWorkspaceCSharpUri(def.uri, params.projectRoot)) {
          if (refIdent !== undefined) {
            skippedExternalTypes.add(refIdent);
          }
          return undefined;
        }
        if (refIdent !== undefined) {
          defPosByType.set(refIdent, { uri: def.uri, line: def.range.startLine });
        }
      }
      if (def !== undefined && languageId === "rust") {
        const refIdent = identifierAtCursor(c, fileLineCache);
        const declLine = narrowRustDeclLine(
          def.uri,
          def.range.startLine,
          def.range.startCharacter,
          def.range.endLine,
          refIdent,
          fileLineCache,
        );
        if (refIdent !== undefined) {
          defPosByType.set(refIdent, { uri: def.uri, line: declLine });
        }
      }
      return def;
    },
    qualifyImport: (c) => extractor.qualifyImport(c),
    ...(typeof extractor.references === "function"
      ? { references: (c, q) => extractor.references!(c, q) }
      : {}),
    ...(typeof extractor.resolveTypeCursorByName === "function"
      ? {
          resolveTypeCursorByName: async (
            name: string,
            hint?: Parameters<NonNullable<SurfaceExtractor["resolveTypeCursorByName"]>>[1],
          ) => {
            const resolvedCur = await extractor.resolveTypeCursorByName!(name, hint);
            if (resolvedCur !== undefined && languageId === "csharp") {
              if (isNonWorkspaceCSharpUri(resolvedCur.uri, params.projectRoot)) {
                skippedExternalTypes.add(name);
                return undefined;
              }
              knownCsDeclCursors.set(cursorKeyOf(resolvedCur), name);
              defPosByType.set(name, { uri: resolvedCur.uri, line: resolvedCur.line });
            }
            return resolvedCur;
          },
        }
      : {}),
    membersOfType: async (defCursor, budgetMs, opts) => {
      const members = await extractor.membersOfType(defCursor, budgetMs, opts);
      const cursorKey = cursorKeyOf(defCursor);
      if (rootDefCursorKey === undefined) {
        rootDefCursorKey = cursorKey;
      }
      if (cursorKey === rootDefCursorKey) {
        rootMembers = members;
      }
      pendingModifiers =
        typeof extractor.fieldModifiersOfType === "function"
          ? extractor.fieldModifiersOfType(defCursor)
          : undefined;
      return members;
    },
  };
  // Strictly read-only disk lookup: `shapeWithExtractor` runs inside
  // `pool.withRead`, so it must never mutate server overlays via `ensureOpen`.
  const openFile = async (uri: string): Promise<string | undefined> => {
    try {
      const raw = readText(fileURLToPath(uri));
      return raw !== undefined ? raw.replace(/^\uFEFF/, "") : undefined;
    } catch {
      return undefined;
    }
  };

  const bound: CrossFileBound = {
    D_MAX: FRONTIER_SHAPE_BOUNDS.depth,
    N_MAX: FRONTIER_SHAPE_BOUNDS.breadth,
  };
  const shape = await resolveCrossFileShape(
    instrumentedExtractor,
    cursor,
    bound,
    openFile,
    hooks,
    walkRootName,
  );

  let definedInFile: string | undefined;
  try {
    definedInFile = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    definedInFile = undefined;
  }
  const definedIn = definedInFile ?? cursor.uri;
  const definedLine = cursor.line + 1;

  // Only genuine callable methods belong under `Methods of ...`, never
  // function-typed property/struct fields (already rendered inside the def body),
  // and never `String.prototype`/`Number.prototype`/`Boolean.prototype` noise
  // on TypeScript primitive/literal-union type aliases.
  const rootType = shape.types.get(walkRootName);
  const suppressTsPrimitiveMethods =
    TS_LANGUAGES.has(languageId) &&
    (isPrimitiveAliasHover(rootType?.signature) ||
      (typeof extractor.isPrimitiveAliasType === "function" && extractor.isPrimitiveAliasType(cursor)));
  const tsPrimitiveProtoNames =
    !suppressTsPrimitiveMethods &&
    TS_LANGUAGES.has(languageId) &&
    typeof extractor.primitivePrototypeMemberNames === "function"
      ? extractor.primitivePrototypeMemberNames(cursor)
      : undefined;

  const rootFieldNames = new Set<string>([
    ...(rootMembers ?? []).filter((m) => m.kind === "field").map((m) => m.name),
    ...(rootType?.fields ?? []).map((f) => f.name),
  ]);
  const rootCallableNames = new Set<string>(
    (rootMembers ?? []).filter((m) => m.kind === "method" || m.kind === "function").map((m) => m.name),
  );
  let rootMethods = suppressTsPrimitiveMethods
    ? []
    : (rootType?.methods ?? []).filter((line) => {
        if (!isCallableMethodLine(line)) {
          return false;
        }
        const ident = leadingMemberIdent(line);
        if (ident !== undefined && tsPrimitiveProtoNames !== undefined && tsPrimitiveProtoNames.has(ident)) {
          return false;
        }
        return ident === undefined || !rootFieldNames.has(ident) || rootCallableNames.has(ident);
      });

  if (languageId === "rust") {
    const defLines = definedInFile !== undefined ? readLinesCached(definedInFile, fileLineCache) : undefined;
    rootMethods = decorateRustSameFileMethods(rootMethods, rootMembers, defLines);
    if (definedInFile !== undefined) {
      const externalMethods = await collectRustCrossModuleInherentMethods(
        extractor,
        cursor,
        walkRootName,
        definedInFile,
        rootType?.signature,
        params.projectRoot,
        fileLineCache,
      );
      if (externalMethods.length > 0) {
        rootMethods = [...rootMethods, ...externalMethods];
      }
    }
  } else if (rootMethods.length > 1) {
    const seenMethodLines = new Set<string>();
    rootMethods = rootMethods.filter((line) => {
      const key = line.trim();
      if (seenMethodLines.has(key)) {
        return false;
      }
      seenMethodLines.add(key);
      return true;
    });
  }
  if (languageId === "go" && rootMethods.length > 0) {
    rootMethods = prioritizeGoMethods(rootMethods, MEMBER_CAP);
  }

  const seenTransitiveSet =
    params.seenTransitive !== undefined && params.seenTransitive.length > 0
      ? new Set(params.seenTransitive)
      : undefined;
  const baseResolveStruct = toResolveStruct(shape, hooks);
  const resolveStruct = (typeName: string) => {
    const res = baseResolveStruct(typeName);
    if (res === undefined) {
      return undefined;
    }
    if (seenTransitiveSet !== undefined && typeName !== walkRootName) {
      const defUri = shape.types.get(typeName)?.defUri ?? defPosByType.get(typeName)?.uri;
      const key = shapeDefKey(typeName, defUri);
      if (seenTransitiveSet.has(key) || (defUri === undefined && seenTransitiveSet.has(typeName))) {
        return { def: `// ${typeName} (shown above)`, fields: [] };
      }
    }
    if (languageId !== "rust") {
      return res;
    }
    const pos = defPosByType.get(typeName);
    if (pos === undefined) {
      return res;
    }
    try {
      const src = readText(canonicalRoot(fileURLToPath(pos.uri)));
      if (src !== undefined) {
        const derives = extractRustDerivesAbove(src, pos.line);
        const def = prependRustDerives(res.def, derives);
        if (def !== res.def) {
          return { ...res, def };
        }
      }
    } catch {
      // keep original def when URI is not a readable file
    }
    return res;
  };

  const unlimitedBudget = params.budget === 0;
  const rootPreview = resolveStruct(walkRootName);
  const rootDefChars = rootPreview !== undefined ? Buffer.byteLength(rootPreview.def, "utf8") : 0;
  const methodsCharNeed =
    rootMethods.length > 0
      ? Buffer.byteLength(`Methods of \`${walkRootName}\`:`, "utf8") +
        rootMethods.reduce((sum, m) => sum + 1 + Buffer.byteLength(m, "utf8"), 0) +
        2
      : 0;
  const walkBudgetPlan = computeRootPriorityWalkBudget({
    budget: params.budget,
    rootDefChars,
    methodsCharNeed,
  });
  const walkTokMax = unlimitedBudget ? UNLIMITED_SHAPE_TOKENS : walkBudgetPlan.walkTokMax;
  const walkCharBudget = unlimitedBudget ? UNLIMITED_SHAPE_TOKENS * 4 : walkTokMax * 4;

  const walk = walkDataShape(walkRootName, resolveStruct, {
    D_MAX: FRONTIER_SHAPE_BOUNDS.depth,
    B_MAX: FRONTIER_SHAPE_BOUNDS.breadth,
    N_MAX: FRONTIER_SHAPE_BOUNDS.breadth,
    TOK_MAX: walkTokMax,
  });

  // Expand Go named scalar defs with package `const (...)` variants AFTER
  // `walkDataShape` lays out and truncates structs, so const blocks spend the
  // exact leftover walk budget without dropping root enums or starving sibling
  // structs.
  let finalDefs = walk.defs;
  let finalWalkBlock = walk.block;
  if (languageId === "go" && finalDefs.length > 0) {
    const expandedDefs = finalDefs.map((d) => ({ ...d }));
    let currentBlockLen = finalWalkBlock.length;
    let changed = false;
    for (const entry of expandedDefs) {
      if (isShownAbovePlaceholder(entry.def)) {
        continue;
      }
      const scalarName = isGoScalarTypeDef(entry.def);
      const defUri = shape.types.get(entry.name)?.defUri ?? (entry.name === walkRootName ? cursor.uri : undefined);
      if (scalarName === undefined || defUri === undefined) {
        continue;
      }
      try {
        const defFile = canonicalRoot(fileURLToPath(defUri));
        const specs = collectGoPackageConstSpecs(defFile, scalarName);
        if (specs.length === 0) {
          continue;
        }
        const remaining = Math.max(0, walkCharBudget - currentBlockLen);
        const expanded = appendGoConstBlock(entry.def, specs, entry.def.length + remaining);
        if (expanded !== entry.def) {
          currentBlockLen += expanded.length - entry.def.length;
          entry.def = expanded;
          changed = true;
        }
      } catch {
        // keep base def when URI is unreadable
      }
    }
    if (changed) {
      finalDefs = expandedDefs;
      finalWalkBlock = finalDefs.map((d) => d.def).join("\n\n");
    }
  }

  if (languageId === "csharp" && finalDefs.length > 0 && typeof extractor.documentSymbols === "function") {
    const expandedDefs = finalDefs.map((d) => ({ ...d }));
    const docSymbolsCache = new Map<string, unknown>();
    let currentBlockLen = finalWalkBlock.length;
    let changed = false;
    for (const entry of expandedDefs) {
      if (isShownAbovePlaceholder(entry.def)) {
        continue;
      }
      const pos = defPosByType.get(entry.name);
      const defUri =
        pos?.uri ?? shape.types.get(entry.name)?.defUri ?? (entry.name === walkRootName ? cursor.uri : undefined);
      if (defUri === undefined) {
        continue;
      }
      try {
        const defFile = canonicalRoot(fileURLToPath(defUri));
        const fileLines = readLinesCached(defFile, fileLineCache);
        if (fileLines === undefined) {
          continue;
        }
        let rawSymbols: unknown;
        if (docSymbolsCache.has(defUri)) {
          rawSymbols = docSymbolsCache.get(defUri);
        } else {
          rawSymbols = await extractor.documentSymbols(defUri);
          docSymbolsCache.set(defUri, rawSymbols);
        }
        const nestedLines = collectCSharpNestedSubtypeLines(rawSymbols, entry.name, pos?.line, fileLines);
        if (nestedLines.length === 0) {
          continue;
        }
        const remaining = Math.max(0, walkCharBudget - currentBlockLen);
        const expanded = appendCSharpNestedSubtypes(entry.def, nestedLines, entry.def.length + remaining);
        if (expanded !== entry.def) {
          currentBlockLen += expanded.length - entry.def.length;
          entry.def = expanded;
          changed = true;
        }
      } catch {
        // keep base def when URI is unreadable
      }
    }
    if (changed) {
      finalDefs = expandedDefs;
      finalWalkBlock = finalDefs.map((d) => d.def).join("\n\n");
    }
  }

  const explicitTarget = params.targetFile !== undefined ? canonicalRoot(params.targetFile) : undefined;
  let explicitTargetIsDir = false;
  if (explicitTarget !== undefined) {
    try {
      explicitTargetIsDir = fs.statSync(explicitTarget).isDirectory();
    } catch {
      explicitTargetIsDir = false;
    }
  }
  const readForImport =
    languageId === "csharp" ? (p: string) => readText(p)?.replace(/^\uFEFF/, "") : readText;

  const resolveCSharpImportLine = (targetPath: string): { importLine: string; qualifier?: string } | undefined => {
    if (definedInFile === undefined) {
      return undefined;
    }
    const wsRootOpt = params.projectRoot !== undefined ? { workspaceRoot: canonicalRoot(params.projectRoot) } : {};
    const fileText = readForImport(definedInFile);
    if (fileText !== undefined) {
      // Trust cursor-line namespace inspection when disk text is readable so
      // multi-namespace files and `record struct` / global-namespace types never
      // fall back to `importLineFor`'s file-wide `firstSeen` namespace.
      const ns = inspectCSharpTypeAtLine(fileText, cursor.line, walkRootName).namespace;
      if (ns.length === 0) {
        return undefined;
      }
      const synthetic = `namespace ${ns};\nclass ${walkRootName} {}\n`;
      return (
        importLineFor(
          "csharp",
          { name: walkRootName, kind: 5, kindScheme: "lsp", path: definedInFile },
          targetPath,
          {
            fileExists: (p) => fs.existsSync(p),
            readFile: () => synthetic,
            ...wsRootOpt,
          },
        ) ?? { importLine: `using ${ns};` }
      );
    }
    return importLineFor(
      "csharp",
      { name: walkRootName, kind: 5, kindScheme: "lsp", path: definedInFile },
      targetPath,
      {
        fileExists: (p) => fs.existsSync(p),
        readFile: readForImport,
        ...wsRootOpt,
      },
    );
  };

  let imported: { importLine: string; qualifier?: string } | undefined;
  if (definedInFile === undefined) {
    // Non-file URI: skip filesystem-relative import synthesis.
  } else if (explicitTarget !== undefined && !explicitTargetIsDir) {
    if (definedInFile !== explicitTarget) {
      imported =
        languageId === "csharp"
          ? resolveCSharpImportLine(explicitTarget)
          : importLineFor(
              languageId,
              { name: walkRootName, kind: 5, kindScheme: "lsp", path: definedInFile },
              explicitTarget,
              {
                fileExists: (p) => fs.existsSync(p),
                readFile: readForImport,
                ...(params.projectRoot !== undefined ? { workspaceRoot: params.projectRoot } : {}),
              },
            );
    }
  } else if (languageId === "rust" && params.projectRoot !== undefined) {
    const consumer = rustConsumerFile(params.projectRoot, definedInFile);
    if (consumer !== definedInFile) {
      imported = importLineFor(
        languageId,
        { name: walkRootName, kind: 5, kindScheme: "lsp", path: definedInFile },
        consumer,
        {
          fileExists: (p) => fs.existsSync(p),
          readFile: readText,
          workspaceRoot: params.projectRoot,
        },
      );
    }
  } else if (TS_LANGUAGES.has(languageId) && params.projectRoot !== undefined) {
    // Anchor from projectRoot (never from definedIn itself, which would emit a
    // broken self-relative `./model` import).
    const root = canonicalRoot(params.projectRoot);
    const virtualConsumer = path.join(root, "__c80_root__.ts");
    if (path.dirname(definedInFile) !== root) {
      imported = importLineFor(
        languageId,
        { name: walkRootName, kind: 5, kindScheme: "lsp", path: definedInFile },
        virtualConsumer,
        {
          fileExists: (p) => fs.existsSync(p),
          readFile: readText,
          workspaceRoot: root,
        },
      );
    }
  } else if (languageId === "python" && params.projectRoot !== undefined) {
    const root = canonicalRoot(params.projectRoot);
    imported = importLineFor(
      languageId,
      { name: walkRootName, kind: 5, kindScheme: "lsp", path: definedInFile },
      path.join(root, "__c80_root__.py"),
      {
        fileExists: (p) => fs.existsSync(p),
        readFile: readText,
        workspaceRoot: root,
      },
    );
  } else if (languageId === "go" && params.projectRoot !== undefined) {
    const root = canonicalRoot(params.projectRoot);
    imported = importLineFor(
      languageId,
      { name: walkRootName, kind: 5, kindScheme: "lsp", path: definedInFile },
      "",
      {
        fileExists: (p) => fs.existsSync(p),
        readFile: readText,
        workspaceRoot: root,
      },
    );
  } else if (languageId === "csharp") {
    imported = resolveCSharpImportLine("");
  }

  const filteredDropped =
    languageId === "csharp"
      ? walk.dropped.filter((name) => !skippedExternalTypes.has(name) && !CS_CLI_STD_TYPE_NAMES.has(name))
      : [...walk.dropped];
  const filteredDroppedBy =
    languageId === "csharp"
      ? walk.droppedBy.filter(
          (entry) => !skippedExternalTypes.has(entry.name) && !CS_CLI_STD_TYPE_NAMES.has(entry.name),
        )
      : [...walk.droppedBy];

  const rootDefTruncatedByWalk =
    !unlimitedBudget &&
    rootPreview !== undefined &&
    walk.defs.length > 0 &&
    walk.defs[0].name === walkRootName &&
    walk.defs[0].def.length < rootPreview.def.length;

  // Honor `--budget` across data defs, root methods, and shell-safe UTF-8 byte ceiling; 0 = unlimited.
  const displayWsRoot = params.workspaceRoot ?? params.projectRoot;
  const footerLine = formatShapeOmittedFooter(definedInFile, displayWsRoot);
  const footerReserveBytes = Buffer.byteLength(`\n\n${footerLine}`, "utf8");
  const estHeaderLines = [
    `${params.typeName} (${languageId}) in ${definedIn}:${definedLine}`,
    ...(imported !== undefined ? [`import: ${imported.importLine}`] : []),
  ];
  const estHeaderBytes = Buffer.byteLength(estHeaderLines.join("\n"), "utf8") + 1;
  const maxBlockBytes = unlimitedBudget
    ? UNLIMITED_SHAPE_TOKENS * 4
    : params.batchSlot === true
      ? Math.max(0, params.budget * 4)
      : params.budget <= DEFAULT_SHAPE_BUDGET
        ? Math.max(128, Math.min(params.budget * 4, SHAPE_SHELL_SAFE_BYTES - estHeaderBytes))
        : Math.max(0, params.budget * 4);

  let omittedByBudget =
    !unlimitedBudget &&
    (rootDefTruncatedByWalk || filteredDroppedBy.some((entry) => entry.cause === "budget"));

  // Enforce UTF-8 byte ceiling on `finalDefs` (dropping trailing transitive defs
  // first, preserving root declaration + fields ahead of nested types & methods).
  // Keep defs that already fit `params.budget * 4` intact unless UTF-8 encoding
  // or shell-safe ceiling (`SHAPE_SHELL_SAFE_BYTES`) is actually breached.
  if (!unlimitedBudget && finalDefs.length > 0) {
    const shellWalkCap =
      params.batchSlot === true || params.budget > DEFAULT_SHAPE_BUDGET
        ? maxBlockBytes
        : Math.max(128, Math.min(maxBlockBytes, SHAPE_SHELL_SAFE_BYTES - estHeaderBytes - footerReserveBytes));
    const walkCap = Math.max(128, Math.min(maxBlockBytes, shellWalkCap));
    if (Buffer.byteLength(finalWalkBlock, "utf8") > walkCap) {
      const mutableDefs = [...finalDefs];
      while (mutableDefs.length > 1 && Buffer.byteLength(mutableDefs.map((d) => d.def).join("\n\n"), "utf8") > walkCap) {
        const droppedDef = mutableDefs.pop()!;
        omittedByBudget = true;
        if (!filteredDropped.includes(droppedDef.name)) {
          filteredDropped.push(droppedDef.name);
        }
        if (!filteredDroppedBy.some((e) => e.name === droppedDef.name)) {
          filteredDroppedBy.push({ name: droppedDef.name, cause: "budget" });
        }
      }
      if (mutableDefs.length === 1 && Buffer.byteLength(mutableDefs[0].def, "utf8") > walkCap) {
        mutableDefs[0] = { ...mutableDefs[0], def: trimRootDefToUtf8Bytes(mutableDefs[0].def, walkCap) };
        omittedByBudget = true;
      }
      finalDefs = mutableDefs;
      finalWalkBlock = finalDefs.map((d) => d.def).join("\n\n");
    }
  }

  const rootRendered = finalDefs.length > 0 || finalWalkBlock.length > 0;
  const walkBytes = Buffer.byteLength(finalWalkBlock, "utf8");
  const sepBytes = walkBytes > 0 ? 2 : 0;
  const allowFooter = !unlimitedBudget && params.batchSlot !== true;
  const initialMethodAvail = rootRendered
    ? unlimitedBudget
      ? UNLIMITED_SHAPE_TOKENS * 4
      : Math.max(0, maxBlockBytes - walkBytes - sepBytes - (allowFooter && omittedByBudget ? footerReserveBytes : 0))
    : 0;
  let methodOutcome = renderBudgetedMethods(walkRootName, rootMethods, initialMethodAvail);
  if (allowFooter && !omittedByBudget && methodOutcome.omittedCount > 0) {
    omittedByBudget = true;
    const tightenedMethodAvail = Math.max(0, maxBlockBytes - walkBytes - sepBytes - footerReserveBytes);
    if (tightenedMethodAvail < initialMethodAvail) {
      methodOutcome = renderBudgetedMethods(walkRootName, rootMethods, tightenedMethodAvail);
    }
  }
  const blockParts = [methodOutcome.block, finalWalkBlock].filter((part) => part.length > 0);
  if (allowFooter && omittedByBudget && rootRendered) {
    blockParts.push(footerLine);
  }
  const block = blockParts.join("\n\n");

  const emittedDefKeys: string[] = [];
  const located: ShapeDefLocation[] = [];
  for (const entry of finalDefs) {
    if (isShownAbovePlaceholder(entry.def)) {
      continue;
    }
    const defUri =
      shape.types.get(entry.name)?.defUri ??
      defPosByType.get(entry.name)?.uri ??
      (entry.name === walkRootName ? cursor.uri : undefined);
    emittedDefKeys.push(shapeDefKey(entry.name, defUri));
    if (defUri?.startsWith("file:")) {
      const pos = defPosByType.get(entry.name);
      located.push({
        name: entry.name,
        file: canonicalRoot(fileURLToPath(defUri)),
        ...(pos !== undefined && pos.uri === defUri ? { line0: pos.line } : {}),
      });
    }
  }
  const defDocs =
    params.docs === true && extractor.documentSymbols !== undefined
      ? await collectShapeDocs({ documentSymbols: (uri) => extractor.documentSymbols!(uri) }, languageId, located)
      : undefined;

  return {
    status: "ok",
    emittedDefKeys,
    shape: {
      typeName: params.typeName,
      languageId,
      definedIn,
      definedLine,
      ...(imported !== undefined ? { importLine: imported.importLine } : {}),
      defs: finalDefs,
      block,
      dropped: filteredDropped,
      droppedBy: filteredDroppedBy,
      ...(defDocs !== undefined ? { defDocs } : {}),
      ...(shape.macroGenerated !== undefined ? { macroGenerated: shape.macroGenerated.map((m) => m.type) } : {}),
    },
  };
}
