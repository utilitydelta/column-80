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
import { contextBoundsFor, walkTokMaxFor } from "../core/budgetProfile";
import { isPrimitiveAliasHover } from "../core/tsExtraction";
import { isGoExportedName, parseGoPackageClause } from "../core/goExtraction";
import { MEMBER_CAP, type CompletionMember, type SourceCursor, type SurfaceExtractor } from "../core/extraction";
import { canonicalRoot } from "./paths";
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
export const DEFAULT_SHAPE_BUDGET = FRONTIER_SHAPE_BOUNDS.surfaceBudgetTok;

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
}

export type ShapeOutcomeData =
  | { status: "ok"; shape: ShapeResult }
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

function leadingMemberIdent(line: string): string | undefined {
  const m =
    /^(?:(?:pub(?:\s*\([^)]*\))?|public|protected|private|static|readonly|async|unsafe|override|abstract)\s+)*(?:(?:fn|func|def)\s+)?([\p{L}_$][\p{L}\p{Nd}_$]*)/u.exec(
      line.trim(),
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

/** Fit `Methods of \`typeName\`:` into the remaining character budget so a
 *  tight `--budget` never appends an unbounded method list. */
function renderBudgetedMethods(typeName: string, methods: readonly string[], remainingChars: number): string {
  if (methods.length === 0 || remainingChars <= 0) {
    return "";
  }
  const header = `Methods of \`${typeName}\`:`;
  if (header.length + 1 >= remainingChars) {
    return "";
  }
  const kept: string[] = [];
  let used = header.length;
  for (const line of methods) {
    const cost = 1 + line.length;
    if (used + cost > remainingChars) {
      break;
    }
    kept.push(line);
    used += cost;
  }
  return kept.length > 0 ? `${header}\n${kept.join("\n")}` : "";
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
  const walkTokMax = walkTokMaxFor(params.budget);
  const walkCharBudget = walkTokMax * 4;
  const baseResolveStruct = toResolveStruct(shape, hooks);
  const resolveStruct = (typeName: string) => {
    const res = baseResolveStruct(typeName);
    if (res === undefined) {
      return undefined;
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

  let definedInFile: string | undefined;
  try {
    definedInFile = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    definedInFile = undefined;
  }
  const definedIn = definedInFile ?? cursor.uri;
  const definedLine = cursor.line + 1;
  const explicitTarget = params.targetFile !== undefined ? canonicalRoot(params.targetFile) : undefined;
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
  } else if (explicitTarget !== undefined) {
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
  if (rootMethods.length > 1) {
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
  const rootRendered = finalDefs.length > 0 || finalWalkBlock.length > 0;
  // Honor `--budget` across both data defs and root methods (~4 chars/token).
  const totalCharBudget = Math.max(0, params.budget * 4);
  const remainingForMethods = rootRendered
    ? Math.max(0, totalCharBudget - finalWalkBlock.length - (finalWalkBlock.length > 0 ? 2 : 0))
    : 0;
  const methodBlock = renderBudgetedMethods(walkRootName, rootMethods, remainingForMethods);
  const block = [methodBlock, finalWalkBlock].filter((part) => part.length > 0).join("\n\n");

  const filteredDropped =
    languageId === "csharp"
      ? walk.dropped.filter((name) => !skippedExternalTypes.has(name) && !CS_CLI_STD_TYPE_NAMES.has(name))
      : walk.dropped;
  const filteredDroppedBy =
    languageId === "csharp"
      ? walk.droppedBy.filter(
          (entry) => !skippedExternalTypes.has(entry.name) && !CS_CLI_STD_TYPE_NAMES.has(entry.name),
        )
      : walk.droppedBy;

  return {
    status: "ok",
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
      ...(shape.macroGenerated !== undefined ? { macroGenerated: shape.macroGenerated.map((m) => m.type) } : {}),
    },
  };
}
