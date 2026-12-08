/**
 * Compiler-directed remediation for `c80 verify --remediate`.
 *
 * Dispatches diagnostics to each language's real classifier and unresolved-name
 * cursor, resolves Rust `E0432`/`E0433` crates/features offline via `catalog.ts`
 * + `cfgScan.ts`, and extracts real API member surfaces through the warm
 * extractor (never echoing raw compiler text when a real surface exists).
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import type { Diagnostic } from "../core/compilerOracle";
import {
  CrateResolution,
  CursorPosition,
  HallucinationClass,
  assembleCsMemberPayload,
  assembleGoMemberPayload,
  assembleLocalSymbolPayload,
  assembleNeedsFeaturePayload,
  assemblePyMemberPayload,
  assembleSurfacePayload,
  assembleTsMemberPayload,
  assembleTsWrongItemPayload,
  classifyCsHallucination,
  classifyGoHallucination,
  classifyHallucination,
  classifyPyHallucination,
  classifyTsHallucination,
  csUnresolvedNameCursor,
  pyUnresolvedNameCursor,
  tsUnresolvedNameCursor,
  unresolvedNameCursor,
} from "../core/compilerDirected";
import { buildCatalog, fetchMetadataJson, renderCatalog, resolveHostTriple } from "../core/catalog";
import { buildGatingFeatures } from "../core/cfgScan";
import {
  MEMBER_CAP,
  QualifyEdit,
  SourceCursor,
  SurfaceExtractor,
  renderMemberSignatures,
  semanticMembers,
} from "../core/extraction";
import { resolveRustTypeByName, type WorkspaceSymbolCapable } from "./addressing";
import { canonicalRoot } from "./paths";

const TS_LANGUAGES = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);

export type ClassifiedDiagnostic =
  | { kind: "hallucination"; hallucination: HallucinationClass }
  | { kind: "unresolved-name"; cursor: CursorPosition }
  | { kind: "unclassified" };

export interface RemediateParams {
  file: string;
  cursor?: CursorPosition;
  hallucination?: HallucinationClass;
  wantQualify: boolean;
}

export interface RemediateReply {
  payload?: string;
  qualifyEdit?: QualifyEdit;
}

interface Openable {
  ensureOpen?(uri: string, text?: string): void | Promise<void>;
}

/** Language-dispatched hallucination classification + unresolved-name cursor. */
export function classifyDiagnosticForLanguage(
  languageId: string,
  diagnostic: Diagnostic,
  resolution?: CrateResolution,
  localDefs?: Set<string>,
): ClassifiedDiagnostic {
  let classified: HallucinationClass | undefined;
  let unresolved: CursorPosition | undefined;
  if (languageId === "rust") {
    classified = classifyHallucination(diagnostic, resolution, localDefs);
    unresolved = unresolvedNameCursor(diagnostic);
  } else if (TS_LANGUAGES.has(languageId)) {
    classified = classifyTsHallucination(diagnostic, resolution, localDefs);
    unresolved = tsUnresolvedNameCursor(diagnostic);
  } else if (languageId === "python") {
    classified = classifyPyHallucination(diagnostic, resolution, localDefs);
    unresolved = pyUnresolvedNameCursor(diagnostic);
  } else if (languageId === "go") {
    classified = classifyGoHallucination(diagnostic, resolution, localDefs);
    const primary = diagnostic.spans.find((s) => s.isPrimary);
    if (primary !== undefined && /\bundefined:\s+[A-Za-z_][A-Za-z0-9_]*\b/.test(diagnostic.message)) {
      unresolved = { line: primary.lineStart - 1, character: primary.columnStart - 1 };
    }
  } else if (languageId === "csharp") {
    classified = classifyCsHallucination(diagnostic, resolution, localDefs);
    unresolved = csUnresolvedNameCursor(diagnostic);
  }

  if (classified !== undefined) {
    return { kind: "hallucination", hallucination: classified };
  }
  if (unresolved !== undefined) {
    return { kind: "unresolved-name", cursor: unresolved };
  }
  return { kind: "unclassified" };
}

export function hallucinationLabel(classified: ClassifiedDiagnostic): string {
  if (classified.kind === "hallucination") {
    return classified.hallucination.kind;
  }
  return classified.kind;
}

/** Collect top-level Rust type/fn/mod names defined in `source` so a spurious
 *  `use somecrate::Local;` is classified as `local-symbol`, never `wrong-item`. */
export function localRustDefs(source: string): Set<string> {
  const defs = new Set<string>();
  for (const m of source.matchAll(/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:struct|enum|trait|type|fn|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
    defs.add(m[1]);
  }
  return defs;
}

interface CargoMetadataPackage {
  id?: string;
  name?: string;
  manifest_path?: string;
  features?: Record<string, string[]>;
  dependencies?: Array<{ name?: string; rename?: string | null; kind?: string | null }>;
  targets?: Array<{ kind?: string[]; src_path?: string }>;
}

interface CargoMetadataShape {
  packages?: CargoMetadataPackage[];
  workspace_members?: string[];
  resolve?: { nodes?: Array<{ id: string; deps?: Array<{ name: string; pkg: string; dep_kinds?: Array<{ kind?: string | null }> }> }> };
}

let cachedHostTriple: Promise<string | undefined> | undefined;

function getHostTriple(): Promise<string | undefined> {
  if (cachedHostTriple === undefined) {
    cachedHostTriple = resolveHostTriple();
  }
  return cachedHostTriple;
}

/** Offline Rust crate/feature resolution built from `cargo metadata` (with
 *  `CARGO_NET_OFFLINE=true`) + `cfgScan.ts`. Used only when Rust diagnostics
 *  contain `E0432`/`E0433` so clean/method-miss runs pay zero metadata cost. */
export async function loadRustCrateContext(
  crateRoot: string,
): Promise<{ resolution: CrateResolution; catalogPayload: string } | undefined> {
  const hostTriple = await getHostTriple();
  const raw = (await fetchMetadataJson(crateRoot, undefined, hostTriple)) as CargoMetadataShape | undefined;
  if (raw === undefined) {
    return undefined;
  }
  const catalog = buildCatalog(raw as Parameters<typeof buildCatalog>[0]);
  const installed = new Set(catalog.map((e) => e.name.replace(/-/g, "_")));
  const pkgByNormName = new Map<string, CargoMetadataPackage>();
  const pkgById = new Map<string, CargoMetadataPackage>();
  for (const pkg of raw.packages ?? []) {
    if (typeof pkg.name === "string") {
      pkgByNormName.set(pkg.name.replace(/-/g, "_"), pkg);
    }
    if (typeof pkg.id === "string") {
      pkgById.set(pkg.id, pkg);
    }
  }
  // Register renamed Cargo dependencies (`alias_b = { package = "dep_b" }`)
  // under their import identifier so `gatingFeature("alias_b", mod)` resolves
  // the real target package. Apply the active `crateRoot` package last so its
  // own rename wins if two workspace members reuse the same alias.
  const basePkgByNormName = new Map(pkgByNormName);
  const members = new Set(raw.workspace_members ?? []);
  const canonicalCrate = canonicalRoot(crateRoot);
  const nodeById = new Map((raw.resolve?.nodes ?? []).map((n) => [n.id, n]));
  const orderedMembers = (raw.packages ?? [])
    .filter((pkg) => typeof pkg.id === "string" && members.has(pkg.id))
    .sort((a, b) => {
      const aMatch =
        typeof a.manifest_path === "string" && canonicalRoot(path.dirname(a.manifest_path)) === canonicalCrate ? 1 : 0;
      const bMatch =
        typeof b.manifest_path === "string" && canonicalRoot(path.dirname(b.manifest_path)) === canonicalCrate ? 1 : 0;
      return aMatch - bMatch;
    });
  for (const pkg of orderedMembers) {
    const resolvedAliases = new Set<string>();
    const node = pkg.id !== undefined ? nodeById.get(pkg.id) : undefined;
    for (const dep of node?.deps ?? []) {
      const kinds = dep.dep_kinds ?? [];
      const isNormal = kinds.length === 0 || kinds.some((k) => (k.kind ?? null) === null);
      if (!isNormal) {
        continue;
      }
      const target = pkgById.get(dep.pkg);
      if (target !== undefined) {
        const aliasNorm = dep.name.replace(/-/g, "_");
        pkgByNormName.set(aliasNorm, target);
        resolvedAliases.add(aliasNorm);
      }
    }
    for (const dep of pkg.dependencies ?? []) {
      if ((dep.kind ?? null) !== null || typeof dep.rename !== "string" || dep.rename.length === 0) {
        continue;
      }
      const aliasNorm = dep.rename.replace(/-/g, "_");
      if (!resolvedAliases.has(aliasNorm) && typeof dep.name === "string") {
        const target = basePkgByNormName.get(dep.name.replace(/-/g, "_"));
        if (target !== undefined) {
          pkgByNormName.set(aliasNorm, target);
        }
      }
    }
  }
  const gateCache = new Map<string, Map<string, string>>();
  const gatingFeature = (crateName: string, modName: string): string | undefined => {
    const norm = crateName.replace(/-/g, "_");
    let gates = gateCache.get(norm);
    if (gates === undefined) {
      gates = new Map<string, string>();
      const pkg = pkgByNormName.get(norm);
      if (pkg !== undefined && pkg.features !== undefined) {
        const libTarget = (pkg.targets ?? []).find((t) => (t.kind ?? []).includes("lib"));
        const libPath =
          libTarget?.src_path ??
          (pkg.manifest_path !== undefined ? path.join(path.dirname(pkg.manifest_path), "src", "lib.rs") : undefined);
        if (libPath !== undefined) {
          try {
            const src = fs.readFileSync(libPath, "utf8");
            gates = buildGatingFeatures(src, pkg.features);
          } catch {
            // unreadable crate source: stay silent rather than guess
          }
        }
      }
      gateCache.set(norm, gates);
    }
    return gates.get(modName);
  };
  return {
    resolution: {
      isInstalledCrate: (crateName) => installed.has(crateName.replace(/-/g, "_")),
      gatingFeature,
    },
    catalogPayload: renderCatalog(catalog),
  };
}

/** Terminal payloads that need no LSP round trip (e.g. `needs-feature`,
 *  `local-symbol`, `unresolved-crate`, TS `wrong-item`). */
export function terminalPayloadFor(
  languageId: string,
  cls: HallucinationClass,
  catalogPayload?: string,
): string | undefined {
  if (cls.kind === "needs-feature") {
    return assembleNeedsFeaturePayload({ crate: cls.crate, module: cls.module, feature: cls.feature });
  }
  if (cls.kind === "local-symbol") {
    return assembleLocalSymbolPayload({ name: cls.name });
  }
  if (cls.kind === "unresolved-crate") {
    return catalogPayload && catalogPayload.length > 0 ? catalogPayload : undefined;
  }
  if (cls.kind === "wrong-item" && TS_LANGUAGES.has(languageId)) {
    return assembleTsWrongItemPayload({ item: cls.item, module: cls.crate, suggestion: cls.suggestion });
  }
  return undefined;
}

function isValidQualifyEdit(value: unknown): value is QualifyEdit {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const obj = value as { range?: unknown; newText?: unknown };
  return obj.range !== null && typeof obj.range === "object" && typeof obj.newText === "string";
}

function bareTypeName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^(?:&\s*|\*\s*)+/, "")
    .replace(/^(?:const|mut|ref)\s+/, "")
    .trim();
  const withoutArgs = cleaned.split(/[<[(]/)[0].trim();
  const segs = withoutArgs.split(/::|\./);
  return (segs[segs.length - 1] ?? "").trim();
}

async function resolveFallbackMembersByType(
  extractor: SurfaceExtractor & Openable & Partial<WorkspaceSymbolCapable>,
  languageId: string,
  typeName: string,
): Promise<string | undefined> {
  const bare = bareTypeName(typeName);
  if (bare.length === 0) {
    return undefined;
  }
  let defCursor: SourceCursor | undefined;
  if (languageId === "rust" && typeof extractor.workspaceSymbols === "function") {
    const resolved = await resolveRustTypeByName(extractor as WorkspaceSymbolCapable, bare);
    if (resolved.status === "ok") {
      defCursor = resolved.cursor;
    }
  } else if (typeof extractor.resolveTypeCursorByName === "function") {
    defCursor = await extractor.resolveTypeCursorByName(bare);
  }
  if (defCursor === undefined) {
    return undefined;
  }
  if (extractor.ensureOpen !== undefined) {
    try {
      const text = fs.readFileSync(fileURLToPath(defCursor.uri), "utf8");
      await extractor.ensureOpen(defCursor.uri, text);
    } catch {
      // best effort
    }
  }
  try {
    const members = semanticMembers(await extractor.membersOfType(defCursor)).slice(0, MEMBER_CAP);
    const lines = members.map((m) => m.signature ?? m.name).join("\n");
    return lines.length > 0 ? lines : undefined;
  } catch {
    return undefined;
  }
}

function stripRustComments(text: string): string {
  let out = "";
  let blockDepth = 0;
  let inLineComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = i + 1 < text.length ? text[i + 1] : "";
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      } else {
        out += " ";
      }
      continue;
    }
    if (blockDepth > 0) {
      if (ch === "/" && next === "*") {
        blockDepth += 1;
        out += "  ";
        i += 1;
      } else if (ch === "*" && next === "/") {
        blockDepth -= 1;
        out += "  ";
        i += 1;
      } else {
        out += ch === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      out += "  ";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockDepth = 1;
      out += "  ";
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Retarget a Rust path diagnostic cursor (such as E0432 `use dep_a::Bogus;`
 *  or multi-line `use dep_a::{\n  Bogus,\n};`) to the position after `::` so
 *  `completeMembers` queries the target crate/module instead of the calling
 *  crate's root scope. Returns undefined when no enclosing `::` path exists. */
function retargetRustPathCursor(fileText: string | undefined, cursor: SourceCursor): SourceCursor | undefined {
  if (fileText === undefined) {
    return undefined;
  }
  const lines = fileText.split("\n");
  const line = lines[cursor.line];
  if (line === undefined) {
    return undefined;
  }
  // Forward path segment first (e.g. `use dep_a::Bogus;` or `use dep_a::{\n  sub::Bogus,\n};`).
  let end = cursor.character;
  while (end < line.length && /[A-Za-z0-9_:]/.test(line[end])) {
    end += 1;
  }
  const pathSlice = line.slice(cursor.character, end);
  const sep = pathSlice.lastIndexOf("::");
  if (sep >= 0) {
    return { uri: cursor.uri, line: cursor.line, character: cursor.character + sep + 2 };
  }
  // Bounded preceding context across lines for `use dep::\n  Bogus;` and
  // rustfmt multi-line grouped imports `use dep::{\n  Bogus,\n};`.
  const startLine = Math.max(0, cursor.line - 64);
  const prefixLines = lines.slice(startLine, cursor.line);
  prefixLines.push(line.slice(0, cursor.character));
  const cleaned = stripRustComments(prefixLines.join("\n"));
  if (cleaned.trimEnd().endsWith("::")) {
    return cursor;
  }
  let braceDepth = 0;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    const ch = cleaned[i];
    if (ch === "}") {
      braceDepth += 1;
    } else if (ch === ";" && braceDepth === 0) {
      return undefined;
    } else if (ch === "{") {
      if (braceDepth > 0) {
        braceDepth -= 1;
      } else {
        return cleaned.slice(0, i).trimEnd().endsWith("::") ? cursor : undefined;
      }
    }
  }
  return undefined;
}

async function resolveMemberLinesAtCursor(
  extractor: SurfaceExtractor & Openable & Partial<WorkspaceSymbolCapable>,
  languageId: string,
  cursor: SourceCursor,
  typeName: string,
  allowTypeFallback = true,
): Promise<string | undefined> {
  try {
    const members = semanticMembers(await extractor.completeMembers(cursor));
    if (members.length > 0) {
      if (languageId === "rust") {
        const renderable = members.filter((m) => m.signature !== undefined).slice(0, MEMBER_CAP);
        const rendered = renderable.length > 0 ? renderMemberSignatures(renderable) : "";
        if (rendered.length > 0) {
          return rendered;
        }
      }
      const lines = members
        .slice(0, MEMBER_CAP)
        .map((m) => m.signature ?? m.name)
        .join("\n");
      if (lines.length > 0) {
        return lines;
      }
    }
  } catch {
    // degrade to type-definition fallback below
  }
  return allowTypeFallback ? await resolveFallbackMembersByType(extractor, languageId, typeName) : undefined;
}

/** Run LSP-backed surface extraction + optional import qualification for a
 *  single target-file diagnostic inside `c80d` or `tsWorker`. */
export async function remediateWithExtractor(
  extractor: SurfaceExtractor & Openable & Partial<WorkspaceSymbolCapable>,
  languageId: string,
  params: RemediateParams,
): Promise<RemediateReply> {
  const uri = pathToFileURL(params.file).href;
  let fileText: string | undefined;
  try {
    fileText = fs.readFileSync(params.file, "utf8");
  } catch {
    fileText = undefined;
  }
  if (extractor.ensureOpen !== undefined && fileText !== undefined) {
    try {
      await extractor.ensureOpen(uri, fileText);
    } catch {
      // best effort
    }
  }

  let qualifyEdit: QualifyEdit | undefined;
  if (params.wantQualify && params.cursor !== undefined && typeof extractor.qualifyImport === "function") {
    try {
      const candidate = await extractor.qualifyImport({
        uri,
        line: params.cursor.line,
        character: params.cursor.character,
      });
      if (isValidQualifyEdit(candidate)) {
        qualifyEdit = candidate;
      }
    } catch {
      // optional; degrades cleanly
    }
  }

  let payload: string | undefined;
  const cls = params.hallucination;
  if (cls !== undefined) {
    const cursor: SourceCursor = { uri, line: cls.cursor.line, character: cls.cursor.character };
    if (cls.kind === "unresolved-method" || cls.kind === "unresolved-assoc" || cls.kind === "wrong-item") {
      const typeOrCrate = "type" in cls ? cls.type : cls.crate;
      if (languageId === "rust") {
        const prefer = "item" in cls ? cls.item : cls.type;
        let signatures: string | undefined;
        let example: string | undefined;
        let assembled = "";
        if (cls.kind === "unresolved-method") {
          signatures = await resolveMemberLinesAtCursor(extractor, languageId, cursor, typeOrCrate);
          if (signatures) {
            assembled = assembleSurfacePayload({ typeOrCrate, signatures });
          }
          if (assembled.length === 0) {
            try {
              example = await extractor.example(cursor, prefer);
            } catch {
              example = undefined;
            }
            assembled = assembleSurfacePayload({ typeOrCrate, example });
          }
        } else {
          try {
            example = await extractor.example(cursor, prefer);
          } catch {
            example = undefined;
          }
          if (example) {
            assembled = assembleSurfacePayload({ typeOrCrate, example });
          }
          if (assembled.length === 0) {
            if (cls.kind === "wrong-item") {
              const pathCursor = retargetRustPathCursor(fileText, cursor);
              if (pathCursor !== undefined) {
                signatures = await resolveMemberLinesAtCursor(extractor, languageId, pathCursor, typeOrCrate, false);
              }
            } else {
              signatures = await resolveMemberLinesAtCursor(extractor, languageId, cursor, typeOrCrate);
            }
            assembled = assembleSurfacePayload({ typeOrCrate, signatures });
          }
        }
        if (assembled.length > 0) {
          payload = assembled;
        }
      } else if (TS_LANGUAGES.has(languageId)) {
        if (cls.kind === "wrong-item") {
          payload = assembleTsWrongItemPayload({ item: cls.item, module: cls.crate, suggestion: cls.suggestion });
        } else {
          const members = await resolveMemberLinesAtCursor(extractor, languageId, cursor, typeOrCrate);
          if (members !== undefined) {
            payload = assembleTsMemberPayload({ type: typeOrCrate, members });
          }
        }
      } else if (languageId === "python") {
        const members = await resolveMemberLinesAtCursor(extractor, languageId, cursor, typeOrCrate);
        if (members !== undefined) {
          payload = assemblePyMemberPayload({ type: typeOrCrate, members });
        }
      } else if (languageId === "go") {
        const members = await resolveMemberLinesAtCursor(extractor, languageId, cursor, typeOrCrate);
        if (members !== undefined) {
          payload = assembleGoMemberPayload({ type: typeOrCrate, members });
        }
      } else if (languageId === "csharp") {
        const members = await resolveMemberLinesAtCursor(extractor, languageId, cursor, typeOrCrate);
        if (members !== undefined) {
          payload = assembleCsMemberPayload({ type: typeOrCrate, members });
        }
      }
    } else if (cls.kind === "unresolved-field") {
      const members = await resolveMemberLinesAtCursor(extractor, languageId, cursor, cls.type);
      if (members !== undefined) {
        if (languageId === "rust") {
          payload = assembleSurfacePayload({ typeOrCrate: cls.type, signatures: members });
        } else if (TS_LANGUAGES.has(languageId)) {
          payload = assembleTsMemberPayload({ type: cls.type, members });
        } else if (languageId === "python") {
          payload = assemblePyMemberPayload({ type: cls.type, members });
        } else if (languageId === "go") {
          payload = assembleGoMemberPayload({ type: cls.type, members });
        } else if (languageId === "csharp") {
          payload = assembleCsMemberPayload({ type: cls.type, members });
        }
      }
    } else if (cls.kind === "arity-mismatch" && cls.type !== undefined) {
      const members = await resolveFallbackMembersByType(extractor, languageId, cls.type);
      if (members !== undefined) {
        payload =
          languageId === "csharp"
            ? assembleCsMemberPayload({ type: cls.type, members })
            : assembleSurfacePayload({ typeOrCrate: cls.type, signatures: members });
      }
    }
  }

  return {
    ...(payload !== undefined && payload.length > 0 ? { payload } : {}),
    ...(qualifyEdit !== undefined ? { qualifyEdit } : {}),
  };
}
