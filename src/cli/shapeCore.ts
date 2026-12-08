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
import { walkTokMaxFor } from "../core/budgetProfile";
import { isPrimitiveAliasHover } from "../core/tsExtraction";
import type { CompletionMember, SourceCursor, SurfaceExtractor } from "../core/extraction";
import { canonicalRoot } from "./paths";
import type { AmbiguousCandidate, TypeResolveResult } from "./addressing";

export interface ShapeResult {
  typeName: string;
  languageId: string;
  definedIn?: string;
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
 *  field modifiers) outside the `SurfaceExtractor` interface. */
interface Openable {
  ensureOpen?(uri: string, text?: string): void | Promise<void>;
  openDocument?(uri: string, text: string): void;
  fieldModifiersOfType?(defCursor: SourceCursor): Map<string, FieldModifier>;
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
    /^(?:(?:pub(?:\s*\([^)]*\))?|public|protected|private|static|readonly|async|unsafe|override|abstract)\s+)*(?:(?:fn|func|def)\s+)?([A-Za-z_$][\w$]*)/.exec(
      line.trim(),
    );
  return m?.[1];
}

function shapeHooksForCli(
  languageId: string,
  consumePendingModifiers: () => Map<string, FieldModifier> | undefined,
): CrossFileShapeHooks | undefined {
  const base = shapeHooksFor(languageId);
  if (base === undefined || !TS_LANGUAGES.has(languageId)) {
    return base;
  }
  // Scoped to a single shapeWithExtractor run: stores checker-backed `readonly`
  // and `?` flags without changing `f.name` (which tsFieldTypeCursor matches bare).
  const modifiersByType = new Map<string, Map<string, FieldModifier>>();
  return {
    ...base,
    parseFields: (signature, members, defLines) => {
      const pendingMods = consumePendingModifiers();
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
  let pendingModifiers: Map<string, FieldModifier> | undefined;
  let rootDefCursorKey: string | undefined;
  let rootMembers: CompletionMember[] | undefined;
  const hooks = shapeHooksForCli(languageId, () => {
    const out = pendingModifiers;
    pendingModifiers = undefined;
    return out;
  });
  const instrumentedExtractor: SurfaceExtractor = {
    completeMembers: (c, o) => extractor.completeMembers(c, o),
    hoverSurface: (c) => {
      pendingModifiers = undefined;
      return extractor.hoverSurface(c);
    },
    example: (c, prefer) => extractor.example(c, prefer),
    definition: (c) => extractor.definition(c),
    qualifyImport: (c) => extractor.qualifyImport(c),
    ...(typeof extractor.references === "function"
      ? { references: (c, q) => extractor.references!(c, q) }
      : {}),
    ...(typeof extractor.resolveTypeCursorByName === "function"
      ? {
          resolveTypeCursorByName: (
            name: string,
            hint?: Parameters<NonNullable<SurfaceExtractor["resolveTypeCursorByName"]>>[1],
          ) => extractor.resolveTypeCursorByName!(name, hint),
        }
      : {}),
    membersOfType: async (defCursor, budgetMs, opts) => {
      const members = await extractor.membersOfType(defCursor, budgetMs, opts);
      const cursorKey = `${defCursor.uri}\u0000${defCursor.line}\u0000${defCursor.character}`;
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
  const openFile = async (uri: string): Promise<string | undefined> => {
    const text = readText(fileURLToPath(uri));
    if (text !== undefined && extractor.ensureOpen !== undefined) {
      try {
        await extractor.ensureOpen(uri, text);
      } catch {
        // A server refusing the open degrades that edge, not the whole walk.
      }
    }
    return text;
  };

  const bound: CrossFileBound = { D_MAX: 2, N_MAX: 12 };
  const shape = await resolveCrossFileShape(
    instrumentedExtractor,
    cursor,
    bound,
    openFile,
    hooks,
    params.typeName,
  );
  const walk = walkDataShape(params.typeName, toResolveStruct(shape, hooks), {
    D_MAX: 2,
    B_MAX: 4,
    N_MAX: 6,
    TOK_MAX: walkTokMaxFor(params.budget),
  });

  const definedIn = canonicalRoot(fileURLToPath(cursor.uri));
  const explicitTarget = params.targetFile !== undefined ? canonicalRoot(params.targetFile) : undefined;

  let imported: { importLine: string; qualifier?: string } | undefined;
  if (explicitTarget !== undefined) {
    if (definedIn !== explicitTarget) {
      imported = importLineFor(
        languageId,
        { name: params.typeName, kind: 5, kindScheme: "lsp", path: definedIn },
        explicitTarget,
        {
          fileExists: (p) => fs.existsSync(p),
          readFile: readText,
          ...(params.projectRoot !== undefined ? { workspaceRoot: params.projectRoot } : {}),
        },
      );
    }
  } else if (languageId === "rust" && params.projectRoot !== undefined) {
    const consumer = rustConsumerFile(params.projectRoot, definedIn);
    if (consumer !== definedIn) {
      imported = importLineFor(
        languageId,
        { name: params.typeName, kind: 5, kindScheme: "lsp", path: definedIn },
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
    if (path.dirname(definedIn) !== root) {
      imported = importLineFor(
        languageId,
        { name: params.typeName, kind: 5, kindScheme: "lsp", path: definedIn },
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
      { name: params.typeName, kind: 5, kindScheme: "lsp", path: definedIn },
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
      { name: params.typeName, kind: 5, kindScheme: "lsp", path: definedIn },
      "",
      {
        fileExists: (p) => fs.existsSync(p),
        readFile: readText,
        workspaceRoot: root,
      },
    );
  }

  // Only genuine callable methods belong under `Methods of ...`, never
  // function-typed property/struct fields (already rendered inside the def body).
  const rootType = shape.types.get(params.typeName);
  const rootFieldNames = new Set<string>([
    ...(rootMembers ?? []).filter((m) => m.kind === "field").map((m) => m.name),
    ...(rootType?.fields ?? []).map((f) => f.name),
  ]);
  const rootCallableNames = new Set<string>(
    (rootMembers ?? []).filter((m) => m.kind === "method" || m.kind === "function").map((m) => m.name),
  );
  const rootMethods = (rootType?.methods ?? []).filter((line) => {
    if (!isCallableMethodLine(line)) {
      return false;
    }
    const ident = leadingMemberIdent(line);
    return ident === undefined || !rootFieldNames.has(ident) || rootCallableNames.has(ident);
  });
  const rootRendered = walk.defs.length > 0 || walk.block.length > 0;
  // Honor `--budget` across both data defs and root methods (~4 chars/token).
  const totalCharBudget = Math.max(0, params.budget * 4);
  const remainingForMethods = rootRendered
    ? Math.max(0, totalCharBudget - walk.block.length - (walk.block.length > 0 ? 2 : 0))
    : 0;
  const methodBlock = renderBudgetedMethods(params.typeName, rootMethods, remainingForMethods);
  const block = [methodBlock, walk.block].filter((part) => part.length > 0).join("\n\n");

  return {
    status: "ok",
    shape: {
      typeName: params.typeName,
      languageId,
      definedIn,
      ...(imported !== undefined ? { importLine: imported.importLine } : {}),
      defs: walk.defs,
      block,
      dropped: walk.dropped,
      droppedBy: walk.droppedBy,
      ...(shape.macroGenerated !== undefined ? { macroGenerated: shape.macroGenerated.map((m) => m.type) } : {}),
    },
  };
}
