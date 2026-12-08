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
import type { CompletionMember, SourceCursor, SurfaceExtractor } from "../core/extraction";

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

/** The transports expose these document methods but the `SurfaceExtractor`
 *  interface does not; the shape walk needs files open in the server. */
interface Openable {
  ensureOpen?(uri: string, text?: string): void | Promise<void>;
  openDocument?(uri: string, text: string): void;
}

export interface ShapeParams {
  typeName: string;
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

/** A TS quickinfo for an interface is just `interface Order`; the property
 *  types live on the resolved member list. Without this fallback the walk sees
 *  a root with no fields and never reaches `Customer`/`Address`. The extension's
 *  command-path hover carries the body, so this is a headless-only seam and it
 *  is confined to the CLI's hooks rather than changing the product path. */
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

/** The file a Rust caller would import the type into: the crate root's
 *  `lib.rs`/`main.rs` when one exists, else the definition's own file. */
function rustConsumerFile(projectRoot: string, definedIn: string): string {
  for (const candidate of [path.join(projectRoot, "src", "lib.rs"), path.join(projectRoot, "src", "main.rs")]) {
    if (candidate !== definedIn && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return definedIn;
}

function shapeHooksForCli(languageId: string): CrossFileShapeHooks | undefined {  const base = shapeHooksFor(languageId);
  if (base === undefined || !TS_LANGUAGES.has(languageId)) {
    return base;
  }
  return {
    ...base,
    parseFields: (signature, members, defLines) => {
      const fromHover = base.parseFields(signature, members, defLines);
      return fromHover.length > 0 ? fromHover : tsFieldsFromMembers(members);
    },
    // `tsRenderDerivedDef` returns the quickinfo verbatim, and a headless
    // quickinfo for an interface is just `interface Order` with NO body. When
    // fields were derived from the member list, synthesize the body or every
    // transitive def renders as a hollow header.
    renderDef: (derived) => {
      if (derived.fields.length === 0 || /\{/.test(derived.signature)) {
        return base.renderDef(derived);
      }
      const fields = derived.fields.map((f) => `  ${f.name}: ${f.typeName};`).join("\n");
      return `interface ${derived.name} {\n${fields}\n}`;
    },
  };
}

export async function shapeWithExtractor(
  extractor: SurfaceExtractor & Openable,
  languageId: string,
  params: ShapeParams,
): Promise<ShapeResult | undefined> {
  if (typeof extractor.resolveTypeCursorByName !== "function") {
    return undefined;
  }
  const cursor: SourceCursor | undefined = await extractor.resolveTypeCursorByName(params.typeName);
  if (cursor === undefined) {
    return undefined;
  }
  const hooks = shapeHooksForCli(languageId);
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
    extractor,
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

  const definedIn = fileURLToPath(cursor.uri);
  // A same-file target needs no import. With no explicit target the caller
  // asked "what is this type's surface", and the useful import is the one a
  // consumer of the crate/module would write; for Rust anchor that at the
  // crate root's lib.rs/main.rs.
  const explicitTarget = params.targetFile;
  const target =
    explicitTarget ??
    (languageId === "rust" && params.projectRoot !== undefined ? rustConsumerFile(params.projectRoot, definedIn) : definedIn);
  const imported =
    explicitTarget !== undefined && definedIn === explicitTarget
      ? undefined
      : importLineFor(
          languageId,
          { name: params.typeName, kind: 5, kindScheme: "lsp", path: definedIn },
          target,
          {
            fileExists: (p) => fs.existsSync(p),
            readFile: readText,
            ...(params.projectRoot !== undefined ? { workspaceRoot: params.projectRoot } : {}),
          },
        );

  // `walkDataShape` renders FIELDS. Callable member signatures are the other
  // half of a type's surface and belong in the same block. Property lines
  // (TS quickinfo members are `name: Type`) are NOT methods and already ride in
  // the synthesised def; only lines with a parameter list are methods here.
  const rootMethods = (shape.types.get(params.typeName)?.methods ?? []).filter((line) => line.includes("("));
  // If the budget dropped everything, the root did not render either; appending
  // its members outside the walk would silently defeat the budget.
  const rootRendered = walk.defs.length > 0 || walk.block.length > 0;
  const methodBlock =
    rootRendered && rootMethods.length > 0
      ? `Methods of \`${params.typeName}\`:\n${rootMethods.join("\n")}`
      : "";
  const block = [methodBlock, walk.block].filter((part) => part.length > 0).join("\n\n");

  return {
    typeName: params.typeName,
    languageId,
    definedIn,
    ...(imported !== undefined ? { importLine: imported.importLine } : {}),
    defs: walk.defs,
    block,
    dropped: walk.dropped,
    droppedBy: walk.droppedBy,
    ...(shape.macroGenerated !== undefined ? { macroGenerated: shape.macroGenerated.map((m) => m.type) } : {}),
  };
}
