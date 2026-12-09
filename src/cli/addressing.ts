/**
 * CLI-side symbol addressing.
 *
 * Keeps Rust `workspace/symbol` resolution out of `RaLspExtractor` (preserving
 * byte-faithful parity with `RaCommandExtractor` on all extension/live paths),
 * narrows Rust item ranges to the declared identifier token before hovering,
 * and distinguishes absent (`not-found`) from multiple workspace definitions
 * (`ambiguous`) so `c80 shape` emits `ambiguous-symbol` instead of guessing.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import type { SourceCursor } from "../core/extraction";
import { goLspSymbolRole, isPlainGoIdentifier, parseGoPackageClause, parseGoReceiverSymbol } from "../core/goExtraction";
import { attachedCandidateIndex, declarationHeadLine } from "../core/symbols";
import type { KindScheme } from "../core/tightenRatify";
import { canonicalRoot } from "./paths";

export interface AmbiguousCandidate {
  file: string;
  line: number;
  character: number;
}

export type TypeResolveResult =
  | { status: "ok"; cursor: SourceCursor }
  | { status: "not-found" }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[] };

export interface WorkspaceSymbolCapable {
  workspaceSymbols(query: string): Promise<unknown>;
  definition?(
    cursor: SourceCursor,
  ): Promise<
    | {
        uri: string;
        range: { startLine: number; startCharacter: number; endLine: number; endCharacter: number };
      }
    | undefined
  >;
  ensureOpen?(uri: string, text?: string): void | Promise<void>;
}

// LSP SymbolKind values for Rust types: Class(5), Enum(10), Interface/Trait(11),
// Struct(23), TypeParameter/TypeAlias(26).
const RUST_TYPE_KINDS = new Set([5, 10, 11, 23, 26]);

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readCached(filePath: string, cache: Map<string, string[] | undefined>): string[] | undefined {
  if (cache.has(filePath)) {
    return cache.get(filePath);
  }
  try {
    const lines = fs.readFileSync(filePath, "utf8").split("\n");
    cache.set(filePath, lines);
    return lines;
  } catch {
    cache.set(filePath, undefined);
    return undefined;
  }
}

const RUST_CHAR_LITERAL_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

/** Offset-preserving Rust comment & attribute scrubber. Replaces `//...`,
 *  nested `/* ... *\/`, and `#[...]` / `#![...]` attribute contents (including
 *  raw strings `r#"..."#` and char/byte literals `'"'`, `b'"'`, `']'`) with
 *  spaces of identical length so character indices stay exact. */
function scrubRustCommentsAndAttrs(lines: readonly string[], startLine: number, maxLine: number): string[] {
  const out: string[] = [];
  let blockCommentDepth = 0;
  let attrBracketDepth = 0;
  let inAttrString = false;
  let rawStringHashes = -1;

  for (let lineIdx = startLine; lineIdx <= maxLine; lineIdx++) {
    const line = lines[lineIdx];
    const chars = new Array<string>(line.length);
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = i + 1 < line.length ? line[i + 1] : "";

      if (blockCommentDepth > 0) {
        if (ch === "/" && next === "*") {
          blockCommentDepth += 1;
          chars[i] = " ";
          chars[i + 1] = " ";
          i += 1;
          continue;
        }
        if (ch === "*" && next === "/") {
          blockCommentDepth -= 1;
          chars[i] = " ";
          chars[i + 1] = " ";
          i += 1;
          continue;
        }
        chars[i] = " ";
        continue;
      }

      if (attrBracketDepth > 0) {
        chars[i] = " ";
        if (rawStringHashes >= 0) {
          if (ch === "\"") {
            let matchedHashes = true;
            for (let h = 1; h <= rawStringHashes; h++) {
              if (line[i + h] !== "#") {
                matchedHashes = false;
                break;
              }
            }
            if (matchedHashes) {
              for (let h = 1; h <= rawStringHashes; h++) {
                chars[i + h] = " ";
              }
              i += rawStringHashes;
              rawStringHashes = -1;
            }
          }
          continue;
        }
        if (inAttrString) {
          if (ch === "\\" && i + 1 < line.length) {
            chars[i + 1] = " ";
            i += 1;
          } else if (ch === "\"") {
            inAttrString = false;
          }
          continue;
        }
        // Raw string literal inside attribute: `r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`.
        if (ch === "r") {
          const prev = i > 0 ? line[i - 1] : "";
          const prevPrev = i > 1 ? line[i - 2] : "";
          const validStart =
            !/[A-Za-z0-9_]/.test(prev) || ((prev === "b" || prev === "c") && !/[A-Za-z0-9_]/.test(prevPrev));
          if (validStart) {
            let k = i + 1;
            while (k < line.length && line[k] === "#") {
              k += 1;
            }
            if (line[k] === "\"") {
              rawStringHashes = k - (i + 1);
              for (let j = i + 1; j <= k; j++) {
                chars[j] = " ";
              }
              i = k;
              continue;
            }
          }
        }
        // Complete single-line char/byte literal (`'"'`, `b'"'`, `']'`, `'\''`)
        // without entering stateful mode (so lifetimes `'a`/`'static` are safe).
        if (ch === "'") {
          const m = RUST_CHAR_LITERAL_RE.exec(line.slice(i));
          if (m !== null) {
            for (let j = 1; j < m[0].length; j++) {
              chars[i + j] = " ";
            }
            i += m[0].length - 1;
            continue;
          }
        }
        if (ch === "\"") {
          inAttrString = true;
          continue;
        }
        if (ch === "/" && next === "/") {
          for (let k = i; k < line.length; k++) {
            chars[k] = " ";
          }
          break;
        }
        if (ch === "/" && next === "*") {
          blockCommentDepth = 1;
          chars[i + 1] = " ";
          i += 1;
          continue;
        }
        if (ch === "[") {
          attrBracketDepth += 1;
        } else if (ch === "]") {
          attrBracketDepth -= 1;
        }
        continue;
      }

      if (ch === "/" && next === "/") {
        for (let k = i; k < line.length; k++) {
          chars[k] = " ";
        }
        break;
      }
      if (ch === "/" && next === "*") {
        blockCommentDepth = 1;
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 1;
        continue;
      }
      if (ch === "#" && next === "[") {
        attrBracketDepth = 1;
        chars[i] = " ";
        chars[i + 1] = " ";
        i += 1;
        continue;
      }
      if (ch === "#" && next === "!" && line[i + 2] === "[") {
        attrBracketDepth = 1;
        chars[i] = " ";
        chars[i + 1] = " ";
        chars[i + 2] = " ";
        i += 2;
        continue;
      }
      chars[i] = ch;
    }
    out.push(chars.join(""));
  }
  return out;
}

/** Narrow a rust-analyzer `workspace/symbol` `location.range` (which often
 *  starts at `#[derive(...)]` or `pub struct`) onto the type identifier token
 *  itself so `hoverSurface` and `membersOfType` always land on the name. */
export function narrowRustIdentifierCursor(
  uri: string,
  startLine: number,
  startChar: number,
  endLine: number,
  name: string,
  fileCache: Map<string, string[] | undefined>,
): SourceCursor {
  let fsPath: string;
  try {
    fsPath = canonicalRoot(fileURLToPath(uri));
  } catch {
    return { uri, line: startLine, character: startChar };
  }
  const lines = readCached(fsPath, fileCache);
  if (lines === undefined) {
    return { uri, line: startLine, character: startChar };
  }
  const firstLine = Math.max(0, startLine);
  const maxLine = Math.min(lines.length - 1, Math.max(firstLine, endLine));
  const scrubbed = scrubRustCommentsAndAttrs(lines, firstLine, maxLine);
  const declRe = new RegExp(`\\b(?:struct|enum|trait|type|union)\\s+(${escapeRegex(name)})\\b`);
  const wordRe = new RegExp(`\\b(${escapeRegex(name)})\\b`);
  for (let offset = 0; offset < scrubbed.length; offset++) {
    const text = scrubbed[offset];
    const decl = declRe.exec(text);
    if (decl !== null) {
      const col = decl.index + decl[0].length - decl[1].length;
      return { uri, line: firstLine + offset, character: col };
    }
  }
  for (let offset = 0; offset < scrubbed.length; offset++) {
    const text = scrubbed[offset];
    const m = wordRe.exec(text);
    if (m !== null) {
      return { uri, line: firstLine + offset, character: m.index };
    }
  }
  return { uri, line: startLine, character: startChar };
}

function canonicalCursorKey(cursor: SourceCursor): string {
  let pathKey = cursor.uri;
  try {
    pathKey = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    // keep raw URI when unparseable
  }
  return `${pathKey}\u0000${cursor.line}\u0000${cursor.character}`;
}

/** True when `cursor` sits directly on a real `struct|enum|trait|type|union`
 *  declaration of `name` (distinguishing definitions from `pub use` re-exports). */
function isRustTypeDeclAt(
  cursor: SourceCursor,
  name: string,
  fileCache: Map<string, string[] | undefined>,
): boolean {
  let fsPath: string;
  try {
    fsPath = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    return false;
  }
  const lines = readCached(fsPath, fileCache);
  if (lines === undefined || cursor.line < 0 || cursor.line >= lines.length) {
    return false;
  }
  const scrubbed = scrubRustCommentsAndAttrs(lines, cursor.line, cursor.line)[0] ?? "";
  const declRe = new RegExp(`\\b(?:struct|enum|trait|type|union)\\s+(${escapeRegex(name)})\\b`, "g");
  for (const m of scrubbed.matchAll(declRe)) {
    const col = (m.index ?? 0) + m[0].length - m[1].length;
    if (col === cursor.character) {
      return true;
    }
  }
  return false;
}

function isRustAliasDeclAt(
  cursor: SourceCursor,
  name: string,
  fileCache: Map<string, string[] | undefined>,
): boolean {
  let fsPath: string;
  try {
    fsPath = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    return false;
  }
  const lines = readCached(fsPath, fileCache);
  if (lines === undefined || cursor.line < 0 || cursor.line >= lines.length) {
    return false;
  }
  const scrubbed = scrubRustCommentsAndAttrs(lines, cursor.line, cursor.line)[0] ?? "";
  const aliasRe = new RegExp(`\\bas\\s+(${escapeRegex(name)})\\b`, "g");
  for (const m of scrubbed.matchAll(aliasRe)) {
    const col = (m.index ?? 0) + m[0].length - m[1].length;
    if (col === cursor.character) {
      return true;
    }
  }
  return false;
}

function cursorIdentMatches(
  cursor: SourceCursor,
  name: string,
  fileCache: Map<string, string[] | undefined>,
): boolean {
  let fsPath: string;
  try {
    fsPath = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    return false;
  }
  const lines = readCached(fsPath, fileCache);
  if (lines === undefined || cursor.line < 0 || cursor.line >= lines.length) {
    return false;
  }
  const line = lines[cursor.line];
  if (cursor.character < 0 || cursor.character + name.length > line.length) {
    return false;
  }
  if (line.slice(cursor.character, cursor.character + name.length) !== name) {
    return false;
  }
  const before = cursor.character > 0 ? line[cursor.character - 1] : "";
  const after = line[cursor.character + name.length] ?? "";
  return !/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after);
}

function isRustExternalUri(uri: string): boolean {
  return uri.includes("/.cargo/registry/") || uri.includes("/rustlib/") || uri.includes("\\.cargo\\registry\\");
}

function toCandidate(cursor: SourceCursor): AmbiguousCandidate {
  let file = cursor.uri;
  try {
    file = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    // keep raw URI if unparseable
  }
  return { file, line: cursor.line + 1, character: cursor.character };
}

function collectExactRustMatches(
  raw: unknown,
  name: string,
  fileCache: Map<string, string[] | undefined>,
): SourceCursor[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const dedup = new Map<string, SourceCursor>();
  for (const item of raw as Array<{
    name?: unknown;
    kind?: unknown;
    location?: {
      uri?: unknown;
      range?: {
        start?: { line?: unknown; character?: unknown };
        end?: { line?: unknown; character?: unknown };
      };
    };
  }>) {
    if (item?.name !== name || typeof item.kind !== "number" || !RUST_TYPE_KINDS.has(item.kind)) {
      continue;
    }
    const uri = item.location?.uri;
    const startLine = item.location?.range?.start?.line;
    const startChar = item.location?.range?.start?.character;
    const endLine = item.location?.range?.end?.line;
    if (typeof uri !== "string" || typeof startLine !== "number" || typeof startChar !== "number") {
      continue;
    }
    const narrowed = narrowRustIdentifierCursor(
      uri,
      startLine,
      startChar,
      typeof endLine === "number" ? endLine : startLine,
      name,
      fileCache,
    );
    const key = `${narrowed.uri}\u0000${narrowed.line}\u0000${narrowed.character}`;
    if (!dedup.has(key)) {
      dedup.set(key, narrowed);
    }
  }
  return [...dedup.values()];
}

/** CLI-side Rust `workspace/symbol` lookup. Queries workspace scope first
 *  (`name`), refusing duplicate workspace declarations with `ambiguous` instead
 *  of picking `[0]`. Falls back to dependency scope (`${name}*`, rust-analyzer's
 *  dependency-search modifier) only when no workspace symbol matched. */
export async function resolveRustTypeByName(
  ex: WorkspaceSymbolCapable,
  name: string,
  targetFile?: string,
): Promise<TypeResolveResult> {
  const fileCache = new Map<string, string[] | undefined>();
  let all: SourceCursor[] = [];
  try {
    all = collectExactRustMatches(await ex.workspaceSymbols(name), name, fileCache);
  } catch {
    return { status: "not-found" };
  }
  if (all.length === 0 && !name.endsWith("*")) {
    try {
      all = collectExactRustMatches(await ex.workspaceSymbols(`${name}*`), name, fileCache);
    } catch {
      return { status: "not-found" };
    }
  }
  if (all.length === 0) {
    return { status: "not-found" };
  }
  const workspace = all.filter((c) => !isRustExternalUri(c.uri));
  let pool = workspace.length > 0 ? workspace : all;
  if (pool.length === 1) {
    return { status: "ok", cursor: pool[0] };
  }

  // Collapse `pub use` re-exports onto their canonical definitions so Rust
  // facade crates (`pub mod model; pub use model::Order;`), aliased re-exports
  // (`pub use inner::Bar as ReexpAlias;`), and stdlib re-exports
  // (`std::time::Duration` -> `core::time::Duration`) do not falsely refuse as
  // `ambiguous-symbol`, while genuine duplicate declarations or conflicting
  // alias-vs-struct pairs still resolve to distinct definitions and stay
  // `ambiguous`.
  const rankOf = (cursor: SourceCursor): number =>
    isRustTypeDeclAt(cursor, name, fileCache) ? 2 : isRustAliasDeclAt(cursor, name, fileCache) ? 1 : 0;

  if (typeof ex.definition === "function") {
    const byCanonical = new Map<string, { cursor: SourceCursor; rank: number; resolvedViaDef: boolean }>();
    for (const candidate of pool) {
      let canonicalTarget = candidate;
      let representative = candidate;
      let resolvedViaDef = false;
      try {
        const def = await ex.definition(candidate);
        if (def !== undefined) {
          resolvedViaDef = true;
          const defNarrowed = narrowRustIdentifierCursor(
            def.uri,
            def.range.startLine,
            def.range.startCharacter,
            def.range.endLine,
            name,
            fileCache,
          );
          canonicalTarget = defNarrowed;
          // Only swap the representative cursor to the definition target when
          // the target identifier still matches `name`; for aliased re-exports
          // (`pub use inner::Bar as Alias;`), keep `candidate` so downstream
          // `resolveCrossFileShape` sees `Alias` under the root cursor and
          // follows `definition()` to `Bar`.
          if (cursorIdentMatches(defNarrowed, name, fileCache)) {
            representative = defNarrowed;
          }
        }
      } catch {
        // fall back to the candidate cursor itself
      }
      const key = canonicalCursorKey(canonicalTarget);
      const rank = rankOf(representative);
      const existing = byCanonical.get(key);
      if (existing === undefined || rank > existing.rank) {
        byCanonical.set(key, { cursor: representative, rank, resolvedViaDef });
      }
    }
    let resolvedEntries = [...byCanonical.values()];
    const workspaceEntries = resolvedEntries.filter((entry) => !isRustExternalUri(entry.cursor.uri));
    if (workspaceEntries.length > 0) {
      resolvedEntries = workspaceEntries;
    }
    if (resolvedEntries.length > 1 && resolvedEntries.some((entry) => entry.rank === 2)) {
      // Never drop entries that already resolved via `ex.definition` to a
      // distinct canonical type (e.g., `pub use inner::Bar as Conflict` vs
      // `pub struct Conflict`); only drop unresolved non-declaration echoes.
      const filtered = resolvedEntries.filter((entry) => entry.resolvedViaDef || entry.rank === 2);
      if (filtered.length > 0) {
        resolvedEntries = filtered;
      }
    }
    pool = resolvedEntries.map((entry) => entry.cursor);
  } else if (pool.length > 1) {
    const decls = pool.filter((c) => isRustTypeDeclAt(c, name, fileCache));
    if (decls.length > 0 && decls.length < pool.length) {
      pool = decls;
    }
  }

  return disambiguateCandidatesByFile(pool, targetFile);
}

function canonicalFileForUri(uri: string): string {
  try {
    return canonicalRoot(fileURLToPath(uri));
  } catch {
    return uri;
  }
}

function readTextSafe(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function isSameOrInsideDir(childPath: string, rootDir: string): boolean {
  return childPath === rootDir || childPath.startsWith(`${rootDir}${path.sep}`);
}

function isGoVendoredPath(filePath: string, canonRoot: string): boolean {
  const rel = path.relative(canonRoot, filePath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  return rel.split(path.sep).includes("vendor");
}

/** Prefer real workspace TypeScript source files over emitted declaration
 *  files (`.d.ts`, `.d.mts`, `.d.cts`) and `node_modules` across single and
 *  solution-project candidates. Filtering is bypassed only when `targetFile`
 *  both belongs to that category and matches an actual candidate's file or
 *  directory, so passing a `.d.ts` consumer file never re-admits unrelated
 *  emitted `dist/*.d.ts` declarations. */
export function preferWorkspaceTsCandidates(
  cursors: readonly SourceCursor[],
  targetFile?: string,
): SourceCursor[] {
  if (cursors.length <= 1) {
    return [...cursors];
  }
  const isDeclFile = (filePath: string): boolean => /\.d\.[cm]?ts$/i.test(filePath);
  const inNodeModules = (filePath: string): boolean => filePath.includes(`${path.sep}node_modules${path.sep}`);
  const canonTarget = targetFile !== undefined && targetFile.length > 0 ? canonicalRoot(targetFile) : undefined;
  const targetDir = canonTarget !== undefined ? path.dirname(canonTarget) : undefined;
  const matchesTargetScope = (filePath: string): boolean =>
    canonTarget !== undefined && (filePath === canonTarget || path.dirname(filePath) === targetDir);

  let pool = [...cursors];
  const keepNodeModules =
    canonTarget !== undefined &&
    inNodeModules(canonTarget) &&
    pool.some((c) => {
      const f = canonicalFileForUri(c.uri);
      return inNodeModules(f) && matchesTargetScope(f);
    });
  if (!keepNodeModules) {
    const nonNm = pool.filter((c) => !inNodeModules(canonicalFileForUri(c.uri)));
    if (nonNm.length > 0) {
      pool = nonNm;
    }
  }
  const keepDecl =
    canonTarget !== undefined &&
    isDeclFile(canonTarget) &&
    pool.some((c) => {
      const f = canonicalFileForUri(c.uri);
      return isDeclFile(f) && matchesTargetScope(f);
    });
  if (!keepDecl) {
    const nonDecl = pool.filter((c) => !isDeclFile(canonicalFileForUri(c.uri)));
    if (nonDecl.length > 0) {
      pool = nonDecl;
    }
  }
  return pool;
}

/** Narrow multiple workspace type candidates using `--file <path>`:
 *  1. Exactly one candidate declared in `realpath(targetFile)` -> resolve to it.
 *  2. Else exactly one candidate declared in `dirname(realpath(targetFile))`
 *     (and matching Go `package` clause when `.go` files share a directory) -> resolve to it.
 *  3. Otherwise report all candidates as `ambiguous` (never guess). */
export function disambiguateCandidatesByFile(
  cursors: readonly SourceCursor[],
  targetFile?: string,
  readFile: (p: string) => string | undefined = readTextSafe,
): TypeResolveResult {
  const dedup = new Map<string, SourceCursor>();
  for (const c of cursors) {
    const key = canonicalCursorKey(c);
    if (!dedup.has(key)) {
      dedup.set(key, c);
    }
  }
  const pool = [...dedup.values()];
  if (pool.length === 0) {
    return { status: "not-found" };
  }
  if (pool.length === 1) {
    return { status: "ok", cursor: pool[0] };
  }
  if (targetFile !== undefined && targetFile.length > 0) {
    const canonTarget = canonicalRoot(targetFile);
    const inExactFile = pool.filter((c) => canonicalFileForUri(c.uri) === canonTarget);
    if (inExactFile.length === 1) {
      return { status: "ok", cursor: inExactFile[0] };
    }
    const targetDir = path.dirname(canonTarget);
    const inSameDir = pool.filter((c) => path.dirname(canonicalFileForUri(c.uri)) === targetDir);
    if (inSameDir.length === 1) {
      return { status: "ok", cursor: inSameDir[0] };
    }
    if (inSameDir.length > 1 && canonTarget.endsWith(".go")) {
      const targetPkg = parseGoPackageClause(readFile(canonTarget));
      if (targetPkg !== undefined) {
        const samePkg = inSameDir.filter((c) => parseGoPackageClause(readFile(canonicalFileForUri(c.uri))) === targetPkg);
        if (samePkg.length === 1) {
          return { status: "ok", cursor: samePkg[0] };
        }
      }
    }
  }
  return { status: "ambiguous", candidates: pool.map(toCandidate) };
}

/** Split a Go type query into optional package qualifier + bare type name:
 *  `table.Options` -> `{ qualifier: "table", bareName: "Options" }`,
 *  `example.com/badger/table.Options` -> `{ qualifier: "example.com/badger/table", bareName: "Options" }`,
 *  `Options` -> `{ bareName: "Options" }`. */
export function parseGoQualifiedTypeName(raw: string): { qualifier?: string; bareName: string } {
  const dot = raw.lastIndexOf(".");
  if (dot <= 0 || dot === raw.length - 1) {
    return { bareName: raw };
  }
  const qualifier = raw.slice(0, dot);
  const bareName = raw.slice(dot + 1);
  if (qualifier.startsWith(".") || qualifier.endsWith(".") || !isPlainGoIdentifier(bareName)) {
    return { bareName: raw };
  }
  return { qualifier, bareName };
}

/** Extract Go container type cursors from raw gopls `workspace/symbol` replies,
 *  matching bare (`Options`), package-prefixed (`table.Options`), and
 *  import-path-prefixed (`example.com/badger/table.Options`) symbol names while
 *  rejecting fields, methods, constants, and functions. */
export function extractGoTypeCandidates(
  raw: unknown,
  queryName: string,
  projectRoot?: string,
  readFile: (p: string) => string | undefined = readTextSafe,
  allowVendored = false,
): SourceCursor[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const { qualifier, bareName } = parseGoQualifiedTypeName(queryName);
  const pkgCache = new Map<string, string | undefined>();
  const pkgOf = (filePath: string): string | undefined => {
    if (!pkgCache.has(filePath)) {
      pkgCache.set(filePath, parseGoPackageClause(readFile(filePath)));
    }
    return pkgCache.get(filePath);
  };

  const dedup = new Map<string, { cursor: SourceCursor; filePath: string }>();
  for (const item of raw as Array<{
    name?: unknown;
    kind?: unknown;
    containerName?: unknown;
    location?: {
      uri?: unknown;
      range?: { start?: { line?: unknown; character?: unknown } };
    };
  }>) {
    if (typeof item?.name !== "string" || goLspSymbolRole(item.kind) !== "container") {
      continue;
    }
    const symName = item.name;
    const dot = symName.lastIndexOf(".");
    const symBare = dot >= 0 ? symName.slice(dot + 1) : symName;
    if (symBare !== bareName) {
      continue;
    }
    if (dot >= 0 && symName[dot - 1] === ")") {
      continue;
    }
    const uri = item.location?.uri;
    const line = item.location?.range?.start?.line;
    const character = item.location?.range?.start?.character;
    if (typeof uri !== "string" || typeof line !== "number" || typeof character !== "number") {
      continue;
    }
    const filePath = canonicalFileForUri(uri);
    const containerName = typeof item.containerName === "string" ? item.containerName : "";
    if (qualifier !== undefined) {
      let matched: boolean;
      if (qualifier.includes("/")) {
        matched = containerName === qualifier || (containerName.length > 0 && containerName.endsWith(`/${qualifier}`));
      } else {
        const pkgClause = pkgOf(filePath);
        if (pkgClause !== undefined) {
          // An explicit Go `package` clause is authoritative over directory name
          // or import-path suffix (e.g. `bar/b.go` declaring `package baz`).
          matched = pkgClause === qualifier;
        } else {
          const dirName = path.basename(path.dirname(filePath));
          matched =
            containerName === qualifier ||
            (containerName.length > 0 && containerName.endsWith(`/${qualifier}`)) ||
            dirName === qualifier ||
            (containerName === "" && symName === `${qualifier}.${bareName}`);
        }
      }
      if (!matched) {
        continue;
      }
    }
    const cursor: SourceCursor = { uri, line, character };
    const key = canonicalCursorKey(cursor);
    if (!dedup.has(key)) {
      dedup.set(key, { cursor, filePath });
    }
  }

  const all = [...dedup.values()];
  if (projectRoot !== undefined && projectRoot.length > 0) {
    const canonRoot = canonicalRoot(projectRoot);
    const inWorkspace = all.filter((entry) => isSameOrInsideDir(entry.filePath, canonRoot));
    if (inWorkspace.length > 0) {
      if (!allowVendored) {
        const nonVendored = inWorkspace.filter((entry) => !isGoVendoredPath(entry.filePath, canonRoot));
        if (nonVendored.length > 0) {
          return nonVendored.map((entry) => entry.cursor);
        }
      }
      return inWorkspace.map((entry) => entry.cursor);
    }
  }
  return all.map((entry) => entry.cursor);
}

/** CLI-side Go `workspace/symbol` lookup supporting multi-package ambiguity,
 *  qualified `pkg.Type` addressing, and `--file` disambiguation. */
export async function resolveGoTypeByName(
  ex: WorkspaceSymbolCapable,
  name: string,
  targetFile?: string,
  projectRoot?: string,
): Promise<TypeResolveResult> {
  const { qualifier, bareName } = parseGoQualifiedTypeName(name);
  const allowVendored =
    targetFile !== undefined &&
    targetFile.length > 0 &&
    projectRoot !== undefined &&
    projectRoot.length > 0 &&
    isGoVendoredPath(canonicalRoot(targetFile), canonicalRoot(projectRoot));
  let candidates: SourceCursor[] = [];
  try {
    candidates = extractGoTypeCandidates(await ex.workspaceSymbols(name), name, projectRoot, readTextSafe, allowVendored);
  } catch {
    return { status: "not-found" };
  }
  if (qualifier !== undefined && candidates.length === 0) {
    try {
      candidates = extractGoTypeCandidates(
        await ex.workspaceSymbols(bareName),
        name,
        projectRoot,
        readTextSafe,
        allowVendored,
      );
    } catch {
      return { status: "not-found" };
    }
  }
  return disambiguateCandidatesByFile(candidates, targetFile);
}

// ---------------------------------------------------------------------------
// Callable target parsing and resolution (`c80 callers <file>::<symbol>` /
// `<file>:<line>`).
// ---------------------------------------------------------------------------

export type CallableSpec =
  | { kind: "symbol"; symbolSpec: string }
  | { kind: "line"; line: number };

export type ParsedCallableTarget =
  | { kind: "symbol"; filePath: string; symbolSpec: string }
  | { kind: "line"; filePath: string; line: number };

export interface DocumentSymbolCapable {
  documentSymbols(uri: string): Promise<unknown>;
  ensureOpen?(uri: string, text?: string): void | Promise<void>;
}

export interface ResolvedCallableTarget {
  symbol: string;
  kind?: OutlineSymbolKind;
  cursor: SourceCursor;
  /** 1-based definition line of the resolved callable. */
  defLine: number;
  /** 1-based full declaration range start (for `--reach` body slicing). */
  rangeStartLine: number;
  /** 1-based full declaration range end (for `--reach` body slicing). */
  rangeEndLine: number;
}

export type CallableResolveResult =
  | { status: "ok"; target: ResolvedCallableTarget }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

/** Parse `<file>::<symbol>` (including `<file>::<Type::method>` and
 *  `<file>::<Class.method>`) or `<file>:<line>` (1-based positive line). */
export function parseCallableTargetSpec(raw: string): ParsedCallableTarget | undefined {
  if (raw.length === 0) {
    return undefined;
  }
  const dbl = raw.indexOf("::");
  if (dbl > 0) {
    const filePath = raw.slice(0, dbl);
    const symbolSpec = raw.slice(dbl + 2);
    if (filePath.trim().length === 0 || symbolSpec.trim().length === 0) {
      return undefined;
    }
    return { kind: "symbol", filePath, symbolSpec };
  }
  if (dbl === 0) {
    return undefined;
  }
  const lineMatch = /^(.+):(\d+)$/.exec(raw);
  if (lineMatch !== null) {
    const filePath = lineMatch[1];
    const line = Number(lineMatch[2]);
    if (filePath.trim().length === 0 || !Number.isSafeInteger(line) || line < 1) {
      return undefined;
    }
    return { kind: "line", filePath, line };
  }
  return undefined;
}

function callableKindsFor(kindScheme: KindScheme): ReadonlySet<number> {
  // LSP 1-based: Method=6, Constructor=9, Function=12; VS Code 0-based shifts by -1.
  return kindScheme === "lsp" ? new Set([6, 9, 12]) : new Set([5, 8, 11]);
}

function variableCallableFallbackKindsFor(kindScheme: KindScheme): ReadonlySet<number> {
  // LSP 1-based: Property=7, Variable=13, Constant=14; VS Code 0-based shifts by -1.
  return kindScheme === "lsp" ? new Set([7, 13, 14]) : new Set([6, 12, 13]);
}

function isTsLikeLanguage(languageId: string | undefined): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

/** Strip balanced `<...>` or `[...]` generic parameter lists from a container name. */
function stripTypeParams(raw: string): string {
  let out = "";
  let angle = 0;
  let bracket = 0;
  for (const ch of raw) {
    if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && angle > 0) {
      angle -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (angle === 0 && bracket === 0) {
      out += ch;
    }
  }
  return out.trim();
}

/** Normalize a parent container symbol name into ordered match aliases.
 *  Handles Rust `impl Store`, `impl<T> Store<T>`, `impl Trait for Store<T>`,
 *  as well as generic TS/Go/Python container names. */
export function containerAliasesFor(rawName: string): { primary: string; aliases: string[] } {
  const trimmed = rawName.trim();
  const aliases = new Set<string>();
  if (trimmed.length > 0) {
    aliases.add(trimmed);
  }
  const addTypeForms = (expr: string): string => {
    const clean = stripTypeParams(expr).replace(/^\(+|\)+$/g, "").replace(/^\*+/, "").trim();
    if (clean.length > 0) {
      aliases.add(clean);
      const tail = clean.split(/::|\./).pop();
      if (tail !== undefined && tail.length > 0) {
        aliases.add(tail);
        return tail;
      }
      return clean;
    }
    return trimmed;
  };

  if (/^impl\b/.test(trimmed)) {
    const rest = trimmed.replace(/^impl\b/, "").trim();
    const cleaned = stripTypeParams(rest);
    const forMatch = /^(.+?)\s+for\s+(.+)$/.exec(cleaned);
    if (forMatch !== null) {
      const targetPrimary = addTypeForms(forMatch[2]);
      addTypeForms(forMatch[1]);
      return { primary: targetPrimary, aliases: [...aliases] };
    }
    const primary = addTypeForms(cleaned);
    return { primary, aliases: [...aliases] };
  }

  const primary = addTypeForms(trimmed);
  return { primary, aliases: [...aliases] };
}

/** Parse Go receiver method spellings (`(*Store).Save`, `(Store).Save`,
 *  `Store.Save`, `(*Store[T]).Save`) into optional receiver container + bare name. */
export function splitReceiverMethodName(rawName: string): { bareName: string; receiver?: string } {
  const trimmed = rawName.trim();
  const goRecv = /^\(\s*\*?\s*([^)]+)\s*\)\.([\p{L}_][\p{L}\p{Nd}_]*)$/u.exec(trimmed);
  if (goRecv !== null) {
    const { primary } = containerAliasesFor(goRecv[1]);
    return { bareName: goRecv[2], receiver: primary };
  }
  const dotted = /^([\p{L}_][\p{L}\p{Nd}_]*(?:\[[^\]]*\])?)\.([\p{L}_][\p{L}\p{Nd}_]*)$/u.exec(trimmed);
  if (dotted !== null) {
    const { primary } = containerAliasesFor(dotted[1]);
    return { bareName: dotted[2], receiver: primary };
  }
  return { bareName: trimmed };
}

interface RawRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

function asRawRange(raw: unknown): RawRange | undefined {
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const r = raw as {
    start?: { line?: unknown; character?: unknown };
    end?: { line?: unknown; character?: unknown };
  };
  if (
    typeof r.start?.line !== "number" ||
    typeof r.start?.character !== "number" ||
    typeof r.end?.line !== "number" ||
    typeof r.end?.character !== "number"
  ) {
    return undefined;
  }
  return {
    start: { line: r.start.line, character: r.start.character },
    end: { line: r.end.line, character: r.end.character },
  };
}

interface FlattenedCallable {
  rawName: string;
  bareName: string;
  primaryContainers: string[];
  containerAliasLayers: string[][];
  range: RawRange;
  selectionRange?: RawRange;
  kind: number;
  parentKind?: OutlineSymbolKind;
}

function parentContainerKind(
  rawName: string,
  rawKind: number,
  kindScheme: KindScheme,
  languageId: string | undefined,
): OutlineSymbolKind | undefined {
  const k = kindScheme === "lsp" ? rawKind : rawKind + 1;
  if (languageId === "rust" && /^impl\b/.test(rawName.trim())) {
    return "impl";
  }
  if (k === 5) return "class";
  if (k === 11) return languageId === "rust" ? "trait" : "interface";
  if (k === 23) return "struct";
  if (k === 2 || k === 3 || k === 4) return "module";
  return undefined;
}

function flattenCallables(
  raw: unknown,
  allowedKinds: ReadonlySet<number>,
  kindScheme: KindScheme = "lsp",
  languageId?: string,
  parentKind?: OutlineSymbolKind,
  ancestorPrimary: readonly string[] = [],
  ancestorAliases: readonly (readonly string[])[] = [],
  out: FlattenedCallable[] = [],
): FlattenedCallable[] {
  if (!Array.isArray(raw)) {
    return out;
  }
  for (const item of raw) {
    if (item === null || typeof item !== "object") {
      continue;
    }
    const obj = item as {
      name?: unknown;
      kind?: unknown;
      range?: unknown;
      selectionRange?: unknown;
      children?: unknown;
      containerName?: unknown;
      location?: { range?: unknown };
    };
    if (typeof obj.name !== "string" || typeof obj.kind !== "number") {
      continue;
    }
    const range = asRawRange(obj.range) ?? asRawRange(obj.location?.range);
    if (range === undefined) {
      continue;
    }
    const selectionRange = asRawRange(obj.selectionRange);
    const ownPrimary = [...ancestorPrimary];
    const ownAliases = ancestorAliases.map((layer) => [...layer]);
    if (typeof obj.containerName === "string" && obj.containerName.trim().length > 0 && ownPrimary.length === 0) {
      const parsed = containerAliasesFor(obj.containerName);
      ownPrimary.push(parsed.primary);
      ownAliases.push(parsed.aliases);
    }

    if (allowedKinds.has(obj.kind)) {
      const { bareName, receiver } = splitReceiverMethodName(obj.name);
      const entryPrimary = [...ownPrimary];
      const entryAliases = ownAliases.map((layer) => [...layer]);
      if (receiver !== undefined && receiver.length > 0) {
        entryPrimary.push(receiver);
        entryAliases.push([receiver, `(*${receiver})`, `(${receiver})`]);
      }
      out.push({
        rawName: obj.name,
        bareName,
        primaryContainers: entryPrimary,
        containerAliasLayers: entryAliases,
        range,
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        kind: obj.kind,
        ...(parentKind !== undefined ? { parentKind } : {}),
      });
    }

    if (Array.isArray(obj.children) && obj.children.length > 0) {
      const parsed = containerAliasesFor(obj.name);
      const nextParentKind = parentContainerKind(obj.name, obj.kind, kindScheme, languageId);
      flattenCallables(
        obj.children,
        allowedKinds,
        kindScheme,
        languageId,
        nextParentKind,
        [...ownPrimary, parsed.primary],
        [...ownAliases, parsed.aliases],
        out,
      );
    }
  }
  return out;
}

function isIdentMatchAt(line: string, column: number, name: string): boolean {
  if (column < 0 || column + name.length > line.length) {
    return false;
  }
  if (line.slice(column, column + name.length) !== name) {
    return false;
  }
  const before = column > 0 ? line[column - 1] : "";
  const after = line[column + name.length] ?? "";
  return !/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after);
}

/** Narrow a callable's range/selectionRange to the exact identifier token start
 *  position required by `textDocument/prepareCallHierarchy`. Uses
 *  `declarationHeadLine` from `src/core/symbols.ts` to walk past leading doc
 *  comments, attributes, and decorators. */
function narrowCallableCursor(
  uri: string,
  entry: FlattenedCallable,
  lines: readonly string[] | undefined,
  languageId: string | undefined,
): SourceCursor {
  const sel = entry.selectionRange;
  if (lines === undefined || lines.length === 0) {
    const start = sel?.start ?? entry.range.start;
    return { uri, line: start.line, character: start.character };
  }

  if (sel !== undefined && sel.start.line >= 0 && sel.start.line < lines.length) {
    const selLine = lines[sel.start.line];
    if (isIdentMatchAt(selLine, sel.start.character, entry.bareName)) {
      return { uri, line: sel.start.line, character: sel.start.character };
    }
  }

  const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
  const lineComments = languageId === "python" ? ["#"] : [];
  const effEnd = effectiveRangeEndLine0(entry.range);
  const effStart = effectiveRangeStartLine0(entry.range, lines, languageId, effEnd);
  const rawNameHint = sel !== undefined && sel.start.line >= effStart ? sel.start.line : effEnd;
  const nameHintLine = Math.min(lines.length - 1, Math.max(effStart, rawNameHint));
  const startLine = Math.min(nameHintLine, effStart);
  const headLine = declarationHeadLine(getLine, startLine, nameHintLine, lineComments);
  const scanEnd = Math.min(lines.length - 1, Math.max(headLine, sel?.end.line ?? effEnd));
  const escaped = escapeRegex(entry.bareName);
  // Anchor directly after each language's callable keyword (including Go's
  // optional `(recv Type)` receiver) and use capture-group indices so short
  // names (`n`, `c`, `f`, `on`, `s`) never match inside keywords or receivers.
  const declRe = new RegExp(
    `(?:\\bfunc(?:\\s*\\([^)]*\\)\\s*|\\s+)|\\b(?:fn|def)\\s+|\\bfunction(?:\\s*\\*\\s*|\\s+))(${escaped})(?![A-Za-z0-9_$])`,
    "d",
  );
  const callishRe = new RegExp(`(?<![A-Za-z0-9_$])(${escaped})\\s*(?:<[^>]*>|\\[[^\\]]*\\])?\\s*\\(`, "d");
  const wordRe = new RegExp(`(?<![A-Za-z0-9_$])(${escaped})(?![A-Za-z0-9_$])`, "d");

  for (const re of [declRe, callishRe, wordRe]) {
    for (let l = headLine; l <= scanEnd; l++) {
      const m = re.exec(lines[l]);
      const col = m?.indices?.[1]?.[0];
      if (col !== undefined && col >= 0) {
        return { uri, line: l, character: col };
      }
    }
  }

  const fallback = sel?.start ?? entry.range.start;
  return { uri, line: fallback.line, character: fallback.character };
}

function splitQualifiedCallableSpec(spec: string): { containers: string[]; name: string } {
  const trimmed = spec.trim();
  const goRecv = /^\(\s*\*?\s*([^)]+)\s*\)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  if (goRecv !== null) {
    return { containers: [containerAliasesFor(goRecv[1]).primary], name: goRecv[2] };
  }
  const parts = trimmed.split(/::|\./).filter((p) => p.length > 0);
  if (parts.length <= 1) {
    return { containers: [], name: trimmed };
  }
  return {
    containers: parts.slice(0, -1).map((seg) => containerAliasesFor(seg).primary),
    name: parts[parts.length - 1],
  };
}

function matchesContainerSuffix(
  layers: readonly (readonly string[])[],
  wanted: readonly string[],
): boolean {
  if (wanted.length === 0) {
    return true;
  }
  if (layers.length < wanted.length) {
    return false;
  }
  const offset = layers.length - wanted.length;
  for (let i = 0; i < wanted.length; i++) {
    if (!layers[offset + i].includes(wanted[i])) {
      return false;
    }
  }
  return true;
}

function skipWsAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function skipJsString(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i++;
  }
  return text.length;
}

function scanBalancedGroup(text: string, openIdx: number, openCh: "(" | "<"): number {
  let depth = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipJsString(text, i);
      continue;
    }
    if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      i = skipWsAndComments(text, i);
      continue;
    }
    if (openCh === "<" && ch === "=" && text[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (openCh === "<") {
      if (ch === "(") paren++;
      else if (ch === ")" && paren > 0) paren--;
      else if (ch === "{") brace++;
      else if (ch === "}" && brace > 0) brace--;
      else if (ch === "[") bracket++;
      else if (ch === "]" && bracket > 0) bracket--;
      else if (paren === 0 && brace === 0 && bracket === 0) {
        if (ch === "<") {
          depth++;
        } else if (ch === ">") {
          depth--;
          if (depth === 0) {
            return i + 1;
          }
        }
      }
    } else {
      if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
        if (depth === 0) {
          return i + 1;
        }
      }
    }
    i++;
  }
  return -1;
}

/** Balanced TS/JS check that a variable/const binding is initialized to a
 *  function expression or arrow function — skipping balanced type annotations
 *  (including `=>` inside function types) and rejecting parenthesized
 *  non-callable expressions such as `export const X = (1 + 2) * 3;`. */
export function looksLikeJsFunctionBinding(
  lines: readonly string[],
  startLineIdx: number,
  endLineIdx: number,
  name: string,
  nameCharHint?: number,
): boolean {
  if (startLineIdx < 0 || startLineIdx >= lines.length) {
    return false;
  }
  const stopLine = Math.min(lines.length - 1, Math.max(startLineIdx, endLineIdx), startLineIdx + 24);
  const text = lines.slice(startLineIdx, stopLine + 1).join("\n");

  let i = -1;
  if (nameCharHint !== undefined && isIdentMatchAt(lines[startLineIdx], nameCharHint, name)) {
    i = nameCharHint + name.length;
  } else {
    const m = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(name)}(?![A-Za-z0-9_$])`).exec(text);
    if (m !== null) {
      i = m.index + m[0].length;
    }
  }
  if (i < 0) {
    return false;
  }

  // Advance past optional `!` and optional `: <type>` annotation to the top-level `=`.
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let angle = 0;
  let foundAssign = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipJsString(text, i);
      continue;
    }
    if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      i = skipWsAndComments(text, i);
      continue;
    }
    if (ch === "=" && text[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")" && paren > 0) paren--;
    else if (ch === "{") brace++;
    else if (ch === "}" && brace > 0) brace--;
    else if (ch === "[") bracket++;
    else if (ch === "]" && bracket > 0) bracket--;
    else if (ch === "<") angle++;
    else if (ch === ">" && angle > 0) angle--;
    else if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
      if (ch === "=") {
        const prev = i > 0 ? text[i - 1] : "";
        const next = text[i + 1] ?? "";
        if (next === "=" || prev === "!" || prev === "<" || prev === ">" || prev === "=") {
          i += next === "=" ? 2 : 1;
          continue;
        }
        i += 1;
        foundAssign = true;
        break;
      }
      if (ch === ";" || ch === ",") {
        return false;
      }
    }
    i++;
  }
  if (!foundAssign) {
    return false;
  }

  i = skipWsAndComments(text, i);
  if (/^async(?![A-Za-z0-9_$])/.test(text.slice(i))) {
    const afterAsync = skipWsAndComments(text, i + 5);
    if (afterAsync > i + 5 || text[afterAsync] === "(" || text[afterAsync] === "<") {
      i = afterAsync;
    }
  }
  if (/^function(?![A-Za-z0-9_$])/.test(text.slice(i))) {
    return true;
  }
  if (text[i] === "<") {
    const afterGenerics = scanBalancedGroup(text, i, "<");
    if (afterGenerics < 0) {
      return false;
    }
    i = skipWsAndComments(text, afterGenerics);
  }
  // Single bare-identifier arrow parameter: `x => ...`
  const bareParam = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(text.slice(i));
  if (bareParam !== null) {
    const afterParam = skipWsAndComments(text, i + bareParam[0].length);
    return text.startsWith("=>", afterParam);
  }
  // Parenthesized parameter list: `(...) [: ReturnType] => ...`
  if (text[i] !== "(") {
    return false;
  }
  const afterParams = scanBalancedGroup(text, i, "(");
  if (afterParams < 0) {
    return false;
  }
  i = skipWsAndComments(text, afterParams);
  if (text.startsWith("=>", i)) {
    return true;
  }
  if (text[i] !== ":") {
    return false;
  }
  i = skipWsAndComments(text, i + 1);
  let rParen = 0;
  let rBrace = 0;
  let rBracket = 0;
  let rAngle = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipJsString(text, i);
      continue;
    }
    if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      i = skipWsAndComments(text, i);
      continue;
    }
    const atTop = rParen === 0 && rBrace === 0 && rBracket === 0 && rAngle === 0;
    if (ch === "=" && text[i + 1] === ">") {
      if (atTop) {
        return true;
      }
      i += 2;
      continue;
    }
    if (ch === "(") rParen++;
    else if (ch === ")" && rParen > 0) rParen--;
    else if (ch === "{") rBrace++;
    else if (ch === "}" && rBrace > 0) rBrace--;
    else if (ch === "[") rBracket++;
    else if (ch === "]" && rBracket > 0) rBracket--;
    else if (ch === "<") rAngle++;
    else if (ch === ">" && rAngle > 0) rAngle--;
    else if (atTop && (ch === ";" || ch === "=")) {
      return false;
    }
    i++;
  }
  return false;
}

function formatCallableDisplayName(entry: FlattenedCallable, languageId: string | undefined): string {
  if (entry.primaryContainers.length === 0) {
    return entry.bareName;
  }
  const sep = languageId === "rust" ? "::" : ".";
  return `${entry.primaryContainers.join(sep)}${sep}${entry.bareName}`;
}

function rawRangeContains(outer: RawRange, inner: RawRange): boolean {
  const startsBefore =
    outer.start.line < inner.start.line ||
    (outer.start.line === inner.start.line && outer.start.character <= inner.start.character);
  const endsAfter =
    outer.end.line > inner.end.line ||
    (outer.end.line === inner.end.line && outer.end.character >= inner.end.character);
  return startsBefore && endsAfter;
}

/** Collapse TS/JS `exports.fn = function fn(...) {}` / `const fn = function fn(...) {}`
 *  same-line parent/child NavigationTree duplicates onto the inner RHS named
 *  FunctionExpression cursor so `prepareCallHierarchy` succeeds cleanly, while
 *  preserving genuinely separate or nested same-name declarations as ambiguous. */
function collapseTsAssignedNamedFnDuplicates(
  candidates: ReadonlyArray<{ entry: FlattenedCallable; resolved: ResolvedCallableTarget }>,
  lines: readonly string[],
): ResolvedCallableTarget[] {
  if (candidates.length <= 1) {
    return candidates.map((c) => c.resolved);
  }
  const dropped = new Set<number>();
  const symbolOverride = new Map<number, string>();
  for (let a = 0; a < candidates.length; a++) {
    const outer = candidates[a];
    const lineIdx = outer.resolved.cursor.line;
    const lineText = lineIdx >= 0 && lineIdx < lines.length ? lines[lineIdx] : "";
    for (let b = 0; b < candidates.length; b++) {
      if (a === b) {
        continue;
      }
      const inner = candidates[b];
      if (
        inner.entry.bareName === outer.entry.bareName &&
        inner.resolved.cursor.line === lineIdx &&
        inner.resolved.cursor.character > outer.resolved.cursor.character &&
        inner.entry.range.start.line === outer.entry.range.start.line &&
        rawRangeContains(outer.entry.range, inner.entry.range)
      ) {
        const between = lineText.slice(outer.resolved.cursor.character, inner.resolved.cursor.character);
        if (/(?<![=!<>])=(?![=>])/.test(between)) {
          dropped.add(a);
          if (!symbolOverride.has(b)) {
            symbolOverride.set(b, outer.resolved.symbol);
          }
          break;
        }
      }
    }
  }
  const out: ResolvedCallableTarget[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (dropped.has(i)) {
      continue;
    }
    const base = candidates[i].resolved;
    const override = symbolOverride.get(i);
    out.push(override !== undefined ? { ...base, symbol: override } : base);
  }
  return out;
}

function toResolvedTarget(
  uri: string,
  entry: FlattenedCallable,
  lines: readonly string[] | undefined,
  kindScheme: KindScheme,
  languageId: string | undefined,
): ResolvedCallableTarget {
  const cursor = narrowCallableCursor(uri, entry, lines, languageId);
  const effEnd = effectiveRangeEndLine0(entry.range);
  const effStart =
    lines !== undefined ? effectiveRangeStartLine0(entry.range, lines, languageId, effEnd) : entry.range.start.line;
  const mappedKind = mapOutlineSymbolKind({
    lspKind: entry.kind,
    kindScheme,
    rawName: entry.rawName,
    bareName: entry.bareName,
    lines: lines ?? [],
    defLine0: cursor.line,
    rangeStartLine0: effStart,
    rangeEndLine0: effEnd,
    selectionChar0: entry.selectionRange?.start.character,
    languageId,
    ...(entry.parentKind !== undefined ? { parentKind: entry.parentKind } : {}),
  });
  const kind: OutlineSymbolKind = isCallableOutlineKind(mappedKind)
    ? mappedKind
    : entry.primaryContainers.length > 0
      ? "method"
      : "function";
  return {
    symbol: formatCallableDisplayName(entry, languageId),
    kind,
    cursor,
    defLine: cursor.line + 1,
    rangeStartLine: effStart + 1,
    rangeEndLine: effEnd + 1,
  };
}

/**
 * Resolve `<file>::<symbol>` or `<file>:<line>` to a concrete callable target
 * inside `filePath` via `documentSymbols(uri)` with explicit `kindScheme`.
 *
 * Refuses cleanly with `not-found` or `ambiguous` when resolution is not
 * unique — never silently falls back to an empty caller set.
 */
export async function resolveCallableTarget(
  extractor: DocumentSymbolCapable,
  filePath: string,
  spec: CallableSpec,
  kindScheme: KindScheme = "lsp",
  languageId?: string,
): Promise<CallableResolveResult> {
  const canonFile = canonicalRoot(filePath);
  const uri = pathToFileURL(canonFile).href;
  let rawText: string | undefined;
  try {
    rawText = fs.readFileSync(canonFile, "utf8");
  } catch {
    return { status: "not-found", message: `file not found: ${filePath}` };
  }
  const lines = rawText.split(/\r?\n/);

  // Strictly read-only on the extractor: opening/syncing files belongs to the
  // exclusive `withWrite` / `DiskSync` path so concurrent readers under
  // `withRead` never mutate server overlays mid-walk.
  let rawSymbols: unknown;
  try {
    rawSymbols = await extractor.documentSymbols(uri);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "not-found", message: `documentSymbols failed for ${filePath}: ${msg}` };
  }

  const callables = flattenCallables(rawSymbols, callableKindsFor(kindScheme), kindScheme, languageId);
  const isJsFunctionEntry = (entry: FlattenedCallable): boolean => {
    const startIdx = entry.selectionRange?.start.line ?? entry.range.start.line;
    return looksLikeJsFunctionBinding(
      lines,
      startIdx,
      entry.range.end.line,
      entry.bareName,
      entry.selectionRange?.start.character,
    );
  };

  if (spec.kind === "line") {
    if (spec.line < 1 || spec.line > lines.length) {
      return {
        status: "not-found",
        message: `line ${spec.line} is out of range for ${filePath} (${lines.length} lines)`,
      };
    }
    const resolveLineIn = (list: readonly FlattenedCallable[]): CallableResolveResult | undefined => {
      const pairedAll = list.map((entry) => ({
        entry,
        resolved: toResolvedTarget(uri, entry, lines, kindScheme, languageId),
      }));
      const exactLinePairs = pairedAll.filter((p) => p.resolved.defLine === spec.line);
      const exactLine =
        isTsLikeLanguage(languageId) && exactLinePairs.length > 1
          ? collapseTsAssignedNamedFnDuplicates(exactLinePairs, lines)
          : exactLinePairs.map((p) => p.resolved);
      if (exactLine.length === 1) {
        return { status: "ok", target: exactLine[0] };
      }
      if (exactLine.length > 1) {
        return {
          status: "ambiguous",
          candidates: exactLine.map((t) => toCandidate(t.cursor)),
          message: `multiple callable symbols defined on ${filePath}:${spec.line}`,
        };
      }
      const resolvedAll = pairedAll.map((p) => p.resolved);
      const enclosing = resolvedAll
        .filter((t) => t.rangeStartLine <= spec.line && spec.line <= t.rangeEndLine)
        .sort((a, b) => a.rangeEndLine - a.rangeStartLine - (b.rangeEndLine - b.rangeStartLine));
      if (enclosing.length > 0) {
        return { status: "ok", target: enclosing[0] };
      }
      return undefined;
    };

    const direct = resolveLineIn(callables);
    if (direct !== undefined) {
      return direct;
    }
    if (isTsLikeLanguage(languageId)) {
      const varCandidates = flattenCallables(
        rawSymbols,
        variableCallableFallbackKindsFor(kindScheme),
        kindScheme,
        languageId,
      ).filter(isJsFunctionEntry);
      const fallback = resolveLineIn(varCandidates);
      if (fallback !== undefined) {
        return fallback;
      }
    }
    return {
      status: "not-found",
      message: `no callable symbol found at ${filePath}:${spec.line}`,
    };
  }

  const parsed = splitQualifiedCallableSpec(spec.symbolSpec);
  const matchEntries = (list: readonly FlattenedCallable[]): FlattenedCallable[] =>
    list.filter((entry) => {
      if (entry.rawName === spec.symbolSpec) {
        return true;
      }
      if (parsed.containers.length === 0) {
        return entry.bareName === parsed.name;
      }
      return entry.bareName === parsed.name && matchesContainerSuffix(entry.containerAliasLayers, parsed.containers);
    });

  let matched = matchEntries(callables);
  if (matched.length === 0 && isTsLikeLanguage(languageId)) {
    const varCandidates = flattenCallables(
      rawSymbols,
      variableCallableFallbackKindsFor(kindScheme),
      kindScheme,
      languageId,
    ).filter(isJsFunctionEntry);
    matched = matchEntries(varCandidates);
  }

  const dedup = new Map<string, { entry: FlattenedCallable; resolved: ResolvedCallableTarget }>();
  for (const entry of matched) {
    const resolved = toResolvedTarget(uri, entry, lines, kindScheme, languageId);
    const key = canonicalCursorKey(resolved.cursor);
    if (!dedup.has(key)) {
      dedup.set(key, { entry, resolved });
    }
  }
  const uniquePairs = [...dedup.values()];
  const unique =
    isTsLikeLanguage(languageId) && uniquePairs.length > 1
      ? collapseTsAssignedNamedFnDuplicates(uniquePairs, lines)
      : uniquePairs.map((p) => p.resolved);
  if (unique.length === 0) {
    return {
      status: "not-found",
      message: `no callable symbol named '${spec.symbolSpec}' found in ${filePath}`,
    };
  }
  if (unique.length === 1) {
    return { status: "ok", target: unique[0] };
  }
  return {
    status: "ambiguous",
    candidates: unique.map((t) => toCandidate(t.cursor)),
    message: `multiple callable declarations match '${spec.symbolSpec}' in ${filePath}`,
  };
}

// ---------------------------------------------------------------------------
// General symbol classification and addressing (`c80 outline`, `c80 body`).
// ---------------------------------------------------------------------------

export type OutlineSymbolKind =
  | "module"
  | "class"
  | "struct"
  | "interface"
  | "trait"
  | "enum"
  | "type"
  | "impl"
  | "function"
  | "method"
  | "constructor"
  | "constant"
  | "variable"
  | "field"
  | "other";

export interface ResolvedSymbolTarget {
  symbol: string;
  kind: OutlineSymbolKind;
  cursor: SourceCursor;
  /** 1-based declaration head line. */
  defLine: number;
  /** 1-based inclusive LSP symbol range start. */
  rangeStartLine: number;
  /** 1-based inclusive LSP symbol range end. */
  rangeEndLine: number;
  /** True when the resolved symbol is a callable (`function`, `method`, `constructor`). */
  isCallable: boolean;
}

export type SymbolResolveResult =
  | { status: "ok"; target: ResolvedSymbolTarget }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

export function isCallableOutlineKind(kind: OutlineSymbolKind): boolean {
  return kind === "function" || kind === "method" || kind === "constructor";
}

/** LSP `range.end` is exclusive; `{ line: L, character: 0 }` with `L > start.line`
 *  means 0 characters of line `L` belong to the symbol, so the last inclusive
 *  line is `L - 1`. */
export function effectiveRangeEndLine0(range: {
  start: { line: number; character: number };
  end: { line: number; character: number };
}): number {
  return range.end.character === 0 && range.end.line > range.start.line ? range.end.line - 1 : range.end.line;
}

/** Return the first 0-based line that actually belongs to `range`.
 *
 *  Language servers such as `rust-analyzer` attach a trailing `//` or
 *  `/* ... *\/` comment at `character > 0` on the preceding declaration's line
 *  as leading trivia of the next symbol's `DocumentSymbol.range`. When the
 *  prefix before `character` contains non-whitespace code and the remainder of
 *  the line is purely whitespace/comments, advance past that shared line (and
 *  any spanning block comment plus immediately following blank lines) so
 *  outline, body, and cursor narrowing never pull in the preceding item. */
export function effectiveRangeStartLine0(
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  },
  lines: readonly string[],
  languageId?: string,
  effEndLine0?: number,
): number {
  if (lines.length === 0) {
    return Math.max(0, range.start.line);
  }
  const maxIdx = lines.length - 1;
  const start0 = Math.min(maxIdx, Math.max(0, range.start.line));
  const rawEnd = effEndLine0 ?? effectiveRangeEndLine0(range);
  const end0 = Math.min(maxIdx, Math.max(start0, rawEnd));
  if (start0 >= end0 || range.start.character <= 0) {
    return start0;
  }

  const startLine = lines[start0] ?? "";
  if (startLine.slice(0, range.start.character).trim().length === 0) {
    return start0;
  }

  const isRust = languageId === "rust";
  const isPython = languageId === "python";
  let lineIdx = start0;
  let col = range.start.character;
  let blockDepth = 0;

  while (lineIdx <= end0) {
    const text = lines[lineIdx] ?? "";
    let i = col;
    while (i < text.length) {
      if (blockDepth > 0) {
        if (isRust && text[i] === "/" && text[i + 1] === "*") {
          blockDepth++;
          i += 2;
        } else if (text[i] === "*" && text[i + 1] === "/") {
          blockDepth--;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (/\s/.test(text[i])) {
        i++;
        continue;
      }
      if (text[i] === "/" && text[i + 1] === "/") {
        i = text.length;
        break;
      }
      if (isPython && text[i] === "#") {
        i = text.length;
        break;
      }
      if (text[i] === "/" && text[i + 1] === "*") {
        blockDepth = 1;
        i += 2;
        continue;
      }
      // Real non-comment code starts on `lineIdx` (e.g. `fn a() {} /* doc */ fn b() {`).
      return lineIdx;
    }

    if (blockDepth === 0) {
      let next = lineIdx + 1;
      while (next < end0 && (lines[next] ?? "").trim() === "") {
        next++;
      }
      return Math.min(end0, next);
    }

    lineIdx++;
    col = 0;
  }

  return end0;
}

/** True for anonymous / synthetic navigation nodes (`<function>`, `<callback>`,
 *  `(anonymous)`, `values.map() callback`) that must never pollute outlines or
 *  symbol resolution. */
export function isAnonymousSymbolName(rawName: string): boolean {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (/^<.*>$/.test(trimmed)) {
    return true;
  }
  if (/^\(anonymous\b/i.test(trimmed)) {
    return true;
  }
  if (/\bcallback\b/i.test(trimmed) && /[()]/.test(trimmed)) {
    return true;
  }
  return false;
}

/** True when `line` is a module import or TS/JS export-list/wildcard re-export
 *  statement rather than a declaration. */
export function isImportDeclarationLine(line: string | undefined, languageId?: string): boolean {
  const trimmed = (line ?? "").trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (languageId === "python") {
    return /^(?:import|from)\s+/.test(trimmed);
  }
  if (languageId === "rust") {
    return /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:use|extern\s+crate)\b/.test(trimmed);
  }
  if (languageId === "go") {
    return /^import(?:\s|\()/.test(trimmed);
  }
  if (isTsLikeLanguage(languageId)) {
    return /^(?:import(?:\s|\{|[*'"])|export\s+(?:type\s+)?(?:\{|\*))/.test(trimmed);
  }
  return /^(?:import|from)\s+/.test(trimmed);
}

const TS_EXPORT_IDENT = "[A-Za-z_$][\\w$]*";
const TS_EXPORT_SPEC_ITEM = `(?:type\\s+)?${TS_EXPORT_IDENT}(?:\\s+as\\s+${TS_EXPORT_IDENT})?`;
const TS_EXPORT_SPECIFIER_LINE_RE = new RegExp(
  `^${TS_EXPORT_SPEC_ITEM}(?:\\s*,\\s*${TS_EXPORT_SPEC_ITEM})*\\s*,?\\s*$`,
);
const TS_EXPORT_CLOSING_SPECIFIER_LINE_RE = new RegExp(
  `^${TS_EXPORT_SPEC_ITEM}(?:\\s*,\\s*${TS_EXPORT_SPEC_ITEM})*\\s*,?\\s*\\}(?:\\s*from\\s*(?:"[^"]*"|'[^']*'))?\\s*;?\\s*$`,
);

/** Strip inline `//` and same-line `/* ... *\/` comments from a TS/JS line
 *  while preserving string/template literals and reporting whether an unclosed
 *  `/*` comment started on this line. */
function scanTsLineComments(line: string): { cleaned: string; unclosedBlockComment: boolean } {
  let out = "";
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1] ?? "";
    if (quote !== undefined) {
      out += ch;
      if (ch === "\\" && quote !== "`" && i + 1 < line.length) {
        out += line[i + 1];
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      return { cleaned: out, unclosedBlockComment: false };
    }
    if (ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        return { cleaned: out, unclosedBlockComment: true };
      }
      out += " ";
      i = end + 1;
      continue;
    }
    out += ch;
  }
  return { cleaned: out, unclosedBlockComment: false };
}

function stripTsInlineComments(line: string): string {
  return scanTsLineComments(line).cleaned;
}

/** Strip leading same-line Rust outer attributes (`#[...]`) and inline block
 *  comments so visibility (`pub`) and keyword classification inspect the
 *  declaration head itself rather than preceding modifiers. */
export function stripLeadingRustAttributes(line: string): string {
  let i = 0;
  const len = line.length;
  while (i < len) {
    while (i < len && /\s/.test(line[i])) {
      i++;
    }
    if (line[i] === "/" && line[i + 1] === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0) {
        if (line[j] === "/" && line[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (line[j] === "*" && line[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      if (depth !== 0) {
        break;
      }
      i = j;
      continue;
    }
    if (line[i] !== "#") {
      break;
    }
    let j = i + 1;
    while (j < len && /\s/.test(line[j])) {
      j++;
    }
    if (line[j] !== "[") {
      break;
    }
    let depth = 1;
    j++;
    let inString = false;
    while (j < len && depth > 0) {
      const ch = line[j];
      if (inString) {
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === '"') {
          inString = false;
        }
        j++;
        continue;
      }
      if (ch === "/" && line[j + 1] === "*") {
        let cDepth = 1;
        j += 2;
        while (j < len && cDepth > 0) {
          if (line[j] === "/" && line[j + 1] === "*") {
            cDepth++;
            j += 2;
          } else if (line[j] === "*" && line[j + 1] === "/") {
            cDepth--;
            j += 2;
          } else {
            j++;
          }
        }
        continue;
      }
      if (j === 0 || !/[\w$]/.test(line[j - 1])) {
        const rawPrefix = /^(?:b|c)?r(#*)"/.exec(line.slice(j));
        if (rawPrefix !== null) {
          const closeDelim = `"${rawPrefix[1]}`;
          const endIdx = line.indexOf(closeDelim, j + rawPrefix[0].length);
          if (endIdx < 0) {
            return line.slice(i).trimStart();
          }
          j = endIdx + closeDelim.length;
          continue;
        }
      }
      if (ch === '"') {
        inString = true;
        j++;
        continue;
      }
      if (ch === "'") {
        const charLit = RUST_CHAR_LITERAL_RE.exec(line.slice(j, j + 16));
        if (charLit !== null) {
          j += charLit[0].length;
          continue;
        }
        j++;
        continue;
      }
      if (ch === "[") {
        depth++;
      } else if (ch === "]") {
        depth--;
      }
      j++;
    }
    if (depth !== 0) {
      break;
    }
    i = j;
  }
  return line.slice(i).trimStart();
}

/** Strip leading same-line TypeScript/JS decorators (`@Ident...(...)` or
 *  `@(expr)`) and inline block comments so visibility (`export`, `private`)
 *  and accessor classification inspect the declaration head itself. */
export function stripLeadingTsDecorators(line: string): string {
  let i = 0;
  const len = line.length;
  const skipBalanced = (start: number, open: string, close: string): number => {
    let depth = 1;
    let j = start + 1;
    let quote: string | undefined;
    while (j < len && depth > 0) {
      const ch = line[j];
      if (quote !== undefined) {
        if (ch === "\\" && quote !== "`") {
          j += 2;
          continue;
        }
        if (ch === quote) {
          quote = undefined;
        }
        j++;
        continue;
      }
      if (ch === "/" && line[j + 1] === "*") {
        const end = line.indexOf("*/", j + 2);
        if (end < 0) {
          return -1;
        }
        j = end + 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        j++;
        continue;
      }
      if (ch === open) {
        depth++;
      } else if (ch === close && !(open === "<" && line[j - 1] === "=")) {
        depth--;
      }
      j++;
    }
    return depth === 0 ? j : -1;
  };

  while (i < len) {
    while (i < len && /\s/.test(line[i])) {
      i++;
    }
    if (line[i] === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        break;
      }
      i = end + 2;
      continue;
    }
    if (line[i] !== "@") {
      break;
    }
    let j = i + 1;
    while (j < len && /\s/.test(line[j])) {
      j++;
    }
    if (j >= len) {
      break;
    }
    if (line[j] === "(") {
      const next = skipBalanced(j, "(", ")");
      if (next < 0) {
        break;
      }
      j = next;
    } else if (/[A-Za-z_$]/.test(line[j])) {
      while (j < len && /[\w$]/.test(line[j])) {
        j++;
      }
      while (j < len && line[j] === ".") {
        j++;
        while (j < len && /[\w$]/.test(line[j])) {
          j++;
        }
      }
    } else {
      break;
    }
    let unclosed = false;
    while (j < len) {
      let k = j;
      while (k < len && /\s/.test(line[k])) {
        k++;
      }
      if (line[k] === "<") {
        const next = skipBalanced(k, "<", ">");
        if (next < 0) {
          unclosed = true;
          break;
        }
        j = next;
        continue;
      }
      if (line[k] === "(") {
        const next = skipBalanced(k, "(", ")");
        if (next < 0) {
          unclosed = true;
          break;
        }
        j = next;
        continue;
      }
      break;
    }
    if (unclosed) {
      break;
    }
    i = j;
  }
  return line.slice(i).trimStart();
}

/** True when a symbol node sits on an import statement or inside a single- or
 *  multi-line TS/JS `export { ... }` / `export type { ... }` / `export *` clause. */
export function isImportOrReexportNode(
  lines: readonly string[],
  defLine0: number,
  startLine0: number,
  languageId?: string,
): boolean {
  if (isImportDeclarationLine(lines[defLine0], languageId) || isImportDeclarationLine(lines[startLine0], languageId)) {
    return true;
  }
  if (isTsLikeLanguage(languageId)) {
    const cleanedDef = stripTsInlineComments(lines[defLine0] ?? "").trim();
    if (TS_EXPORT_SPECIFIER_LINE_RE.test(cleanedDef) || TS_EXPORT_CLOSING_SPECIFIER_LINE_RE.test(cleanedDef)) {
      let inBlockComment = false;
      for (let i = Math.min(defLine0, startLine0) - 1; i >= 0; i--) {
        const rawPrev = (lines[i] ?? "").trim();
        if (inBlockComment) {
          const { cleaned, unclosedBlockComment } = scanTsLineComments(rawPrev);
          if (!unclosedBlockComment) {
            continue;
          }
          inBlockComment = false;
          const beforeOpen = cleaned.trim();
          if (beforeOpen === "") {
            continue;
          }
          const nestedClose = beforeOpen.lastIndexOf("*/");
          if (nestedClose >= 0) {
            const afterNested = beforeOpen.slice(nestedClose + 2).trim();
            if (afterNested !== "" && !TS_EXPORT_SPECIFIER_LINE_RE.test(afterNested)) {
              break;
            }
            inBlockComment = true;
            continue;
          }
          if (/^export\s+(?:type\s+)?\{/.test(beforeOpen) && !beforeOpen.includes("}")) {
            return true;
          }
          if (TS_EXPORT_SPECIFIER_LINE_RE.test(beforeOpen)) {
            continue;
          }
          break;
        }
        if (rawPrev === "") {
          continue;
        }
        const prev = stripTsInlineComments(rawPrev).trim();
        if (prev === "") {
          continue;
        }
        const closeIdx = prev.lastIndexOf("*/");
        if (closeIdx >= 0) {
          const afterClose = prev.slice(closeIdx + 2).trim();
          if (afterClose !== "" && !TS_EXPORT_SPECIFIER_LINE_RE.test(afterClose)) {
            break;
          }
          inBlockComment = true;
          continue;
        }
        if (/^export\s+(?:type\s+)?\{/.test(prev) && !prev.includes("}")) {
          return true;
        }
        // Only interior specifier lines (never a closing `}`) may bridge upward,
        // preventing the scan from crossing a previously closed export block.
        if (TS_EXPORT_SPECIFIER_LINE_RE.test(prev)) {
          continue;
        }
        break;
      }
    }
  }
  return false;
}

const TS_ACCESSOR_DECL_RE =
  /^(?:(?:public|private|protected|static|abstract|override|readonly|declare)\s+)*(?:get|set)\s+(?:[#A-Za-z_$][\w$]*|\[[^\]]+\]|["'][^"']+["']|\d+)\s*\(/;

const TS_DEFAULT_ARROW_RE =
  /^export\s+default\s+(?:async\s+)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/;

function defaultOutlineKindForLsp(k: number): OutlineSymbolKind {
  switch (k) {
    case 2:
    case 3:
    case 4:
      return "module";
    case 5:
      return "class";
    case 6:
      return "method";
    case 7:
    case 8:
    case 22:
      return "field";
    case 9:
      return "constructor";
    case 10:
      return "enum";
    case 11:
      return "interface";
    case 12:
      return "function";
    case 13:
      return "variable";
    case 14:
      return "constant";
    case 23:
      return "struct";
    case 26:
      return "type";
    default:
      return "other";
  }
}

/** Single-source-of-truth classifier from raw LSP/VS Code SymbolKind + disk
 *  declaration head to `OutlineSymbolKind`, shared by `outlineCore` and
 *  `resolveAnySymbolTarget` so `c80 outline` and `c80 body` always agree. */
export function mapOutlineSymbolKind(opts: {
  lspKind: number;
  kindScheme: KindScheme;
  rawName: string;
  bareName: string;
  lines: readonly string[];
  defLine0: number;
  rangeStartLine0: number;
  rangeEndLine0: number;
  selectionChar0?: number;
  languageId?: string;
  parentKind?: OutlineSymbolKind;
  headLineOverride?: string;
}): OutlineSymbolKind {
  const k = opts.kindScheme === "lsp" ? opts.lspKind : opts.lspKind + 1;
  const headLine = (opts.headLineOverride ?? opts.lines[opts.defLine0] ?? "").trim();

  if (opts.languageId === "rust") {
    // Check field/variant LSP kinds before `headLine` keyword patterns so fields
    // inside single-line `pub struct Point { pub x: i32, y: i32 }` never match `struct`.
    if (k === 8 || k === 22 || k === 7) {
      return "field";
    }
    const rustHead = stripLeadingRustAttributes(headLine);
    if (/^impl\b/.test(opts.rawName.trim()) || /^(?:unsafe\s+)?impl\b/.test(rustHead)) {
      return "impl";
    }
    if (
      /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern(?:\s+"[^"]*")?\s+)?fn\b/.test(
        rustHead,
      ) ||
      k === 6 ||
      k === 12
    ) {
      return opts.parentKind === "impl" || opts.parentKind === "trait" || k === 6 ? "method" : "function";
    }
    if (/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?trait\b/.test(rustHead) || k === 11) {
      return "trait";
    }
    if (/^(?:pub(?:\s*\([^)]*\))?\s+)?struct\b/.test(rustHead) || k === 23) {
      return "struct";
    }
    if (/^(?:pub(?:\s*\([^)]*\))?\s+)?enum\b/.test(rustHead) || k === 10) {
      return "enum";
    }
    if (/^(?:pub(?:\s*\([^)]*\))?\s+)?type\b/.test(rustHead) || k === 26) {
      return "type";
    }
    if (/^(?:pub(?:\s*\([^)]*\))?\s+)?mod\b/.test(rustHead) || k === 2 || k === 3) {
      return "module";
    }
    if (/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|static)\b/.test(rustHead) || k === 14) {
      return "constant";
    }
    if (k === 13) {
      return "variable";
    }
    return defaultOutlineKindForLsp(k);
  }

  if (opts.languageId === "go") {
    if (k === 8 || k === 7) {
      return "field";
    }
    if (
      k === 6 ||
      parseGoReceiverSymbol(opts.rawName) !== undefined ||
      /^func\s*\(/.test(headLine) ||
      opts.parentKind === "interface"
    ) {
      return "method";
    }
    if (k === 12 || /^func\b/.test(headLine)) {
      return "function";
    }
    if (k === 23 || /^(?:type\s+)?[\p{L}_][\p{L}\p{Nd}_]*(?:\[[^\]]*\])?\s+struct\b/u.test(headLine)) {
      return "struct";
    }
    if (k === 11 || /^(?:type\s+)?[\p{L}_][\p{L}\p{Nd}_]*(?:\[[^\]]*\])?\s+interface\b/u.test(headLine)) {
      return "interface";
    }
    if (k === 26 || k === 5 || /^type\b/.test(headLine)) {
      return "type";
    }
    if (k === 14 || /^const\b/.test(headLine)) {
      return "constant";
    }
    if (k === 13 || /^var\b/.test(headLine)) {
      return "variable";
    }
    if (k === 2 || k === 3 || k === 4) {
      return "module";
    }
    return defaultOutlineKindForLsp(k);
  }

  if (isTsLikeLanguage(opts.languageId)) {
    const tsHead = stripLeadingTsDecorators(headLine);
    if (k === 5) return "class";
    if (k === 11) return "interface";
    if (k === 10) return "enum";
    if (
      k === 26 ||
      (k !== 7 &&
        opts.parentKind !== "class" &&
        opts.parentKind !== "interface" &&
        /^(?:export\s+)?(?:declare\s+)?type\s+[A-Za-z_$][\w$]*/.test(tsHead))
    ) {
      return "type";
    }
    if (k === 9) return "constructor";
    if (k === 6) return "method";
    if (k === 12) return "function";
    if (k === 2 || k === 3 || k === 4) return "module";
    if (k === 8 || k === 22) return "field";
    if (k === 13 || k === 14 || k === 7) {
      if (k === 7 && TS_ACCESSOR_DECL_RE.test(tsHead)) {
        return "method";
      }
      if ((k === 13 || k === 14) && TS_DEFAULT_ARROW_RE.test(tsHead)) {
        return "function";
      }
      if (
        looksLikeJsFunctionBinding(
          opts.lines,
          opts.defLine0,
          opts.rangeEndLine0,
          opts.bareName,
          opts.selectionChar0,
        )
      ) {
        return opts.parentKind === "class" || opts.parentKind === "interface" ? "method" : "function";
      }
      if (k === 7) return "field";
      return k === 14 ? "constant" : "variable";
    }
    return defaultOutlineKindForLsp(k);
  }

  if (opts.languageId === "python") {
    if (k === 5) return "class";
    if (k === 9 || (opts.bareName === "__init__" && (k === 6 || k === 12 || opts.parentKind === "class"))) {
      return "constructor";
    }
    if (k === 6 || (k === 12 && opts.parentKind === "class")) return "method";
    if (k === 12) return "function";
    if (k === 14) return "constant";
    if (k === 13) {
      return /^[A-Z][A-Z0-9_]*$/.test(opts.bareName) && opts.parentKind === undefined ? "constant" : "variable";
    }
    if (k === 8 || k === 7) return "field";
    if (k === 2 || k === 3) return "module";
    return defaultOutlineKindForLsp(k);
  }

  return defaultOutlineKindForLsp(k);
}

/** Narrow any symbol's range/selectionRange to its declaration-head identifier
 *  cursor, walking past leading doc comments, attributes, and decorators. */
export function narrowAnySymbolCursor(
  uri: string,
  entry: {
    rawName: string;
    bareName: string;
    range: { start: { line: number; character: number }; end: { line: number; character: number } };
    selectionRange?: { start: { line: number; character: number }; end: { line: number; character: number } };
  },
  lines: readonly string[] | undefined,
  languageId: string | undefined,
): SourceCursor {
  const sel = entry.selectionRange;
  if (lines === undefined || lines.length === 0) {
    const start = sel?.start ?? entry.range.start;
    return { uri, line: start.line, character: start.character };
  }

  const isImpl = languageId === "rust" && /^impl\b/.test(entry.rawName.trim());
  if (!isImpl && sel !== undefined && sel.start.line >= 0 && sel.start.line < lines.length) {
    const selLine = lines[sel.start.line];
    if (isIdentMatchAt(selLine, sel.start.character, entry.bareName)) {
      return { uri, line: sel.start.line, character: sel.start.character };
    }
  }

  const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
  const lineComments = languageId === "python" ? ["#"] : [];
  const effEnd = effectiveRangeEndLine0(entry.range);
  const effStart = effectiveRangeStartLine0(entry.range, lines, languageId, effEnd);
  const rawNameHint = sel !== undefined && sel.start.line >= effStart ? sel.start.line : effEnd;
  const nameHintLine = Math.min(lines.length - 1, Math.max(effStart, rawNameHint));
  const startLine = Math.min(nameHintLine, effStart);
  const headLine = declarationHeadLine(getLine, startLine, nameHintLine, lineComments);
  if (isImpl) {
    const implCol = lines[headLine]?.search(/\bimpl\b/) ?? -1;
    return {
      uri,
      line: headLine,
      character:
        implCol >= 0
          ? implCol
          : sel !== undefined && sel.start.line >= effStart
            ? sel.start.character
            : headLine === entry.range.start.line
              ? entry.range.start.character
              : 0,
    };
  }

  const scanEnd = Math.min(lines.length - 1, Math.max(headLine, sel?.end.line ?? effEnd));
  const escaped = escapeRegex(entry.bareName);
  const declRe = new RegExp(
    `(?:\\bfunc(?:\\s*\\([^)]*\\)\\s*|\\s+)|\\b(?:fn|def|class|struct|enum|trait|interface|type|mod|const|let|var|static)\\s+|\\bfunction(?:\\s*\\*\\s*|\\s+))(${escaped})(?![A-Za-z0-9_$])`,
    "d",
  );
  const callishRe = new RegExp(`(?<![A-Za-z0-9_$])(${escaped})\\s*(?:<[^>]*>|\\[[^\\]]*\\])?\\s*\\(`, "d");
  const wordRe = new RegExp(`(?<![A-Za-z0-9_$])(${escaped})(?![A-Za-z0-9_$])`, "d");

  for (const re of [declRe, callishRe, wordRe]) {
    for (let l = headLine; l <= scanEnd; l++) {
      const m = re.exec(lines[l]);
      const col = m?.indices?.[1]?.[0];
      if (col !== undefined && col >= 0) {
        return { uri, line: l, character: col };
      }
    }
  }

  const fallback =
    sel !== undefined && sel.start.line >= effStart
      ? sel.start
      : { line: headLine, character: headLine === entry.range.start.line ? entry.range.start.character : 0 };
  return { uri, line: fallback.line, character: fallback.character };
}

interface FlattenedAnySymbol {
  rawName: string;
  bareName: string;
  primaryContainers: string[];
  containerAliasLayers: string[][];
  range: RawRange;
  effStartLine0: number;
  effEndLine0: number;
  selectionRange?: RawRange;
  lspKind: number;
  outlineKind: OutlineSymbolKind;
  isCallable: boolean;
  insideCallable: boolean;
  depth: number;
  cursor: SourceCursor;
  defLine0: number;
}

const LOCAL_ONLY_KINDS = new Set<OutlineSymbolKind>(["variable", "constant", "field", "other"]);

function flattenAnySymbols(
  raw: unknown,
  uri: string,
  lines: readonly string[],
  kindScheme: KindScheme,
  languageId: string | undefined,
  parentKind: OutlineSymbolKind | undefined = undefined,
  insideCallable = false,
  depth = 0,
  ancestorPrimary: readonly string[] = [],
  ancestorAliases: readonly (readonly string[])[] = [],
  out: FlattenedAnySymbol[] = [],
): FlattenedAnySymbol[] {
  if (!Array.isArray(raw)) {
    return out;
  }
  for (const item of raw) {
    if (item === null || typeof item !== "object") {
      continue;
    }
    const obj = item as {
      name?: unknown;
      kind?: unknown;
      range?: unknown;
      selectionRange?: unknown;
      children?: unknown;
      containerName?: unknown;
      location?: { range?: unknown };
    };
    if (typeof obj.name !== "string" || typeof obj.kind !== "number") {
      continue;
    }
    const range = asRawRange(obj.range) ?? asRawRange(obj.location?.range);
    if (range === undefined) {
      continue;
    }
    if (isAnonymousSymbolName(obj.name)) {
      continue;
    }
    const selectionRange = asRawRange(obj.selectionRange);
    const effEndLine0 = effectiveRangeEndLine0(range);
    const ownPrimary = [...ancestorPrimary];
    const ownAliases = ancestorAliases.map((layer) => [...layer]);
    if (typeof obj.containerName === "string" && obj.containerName.trim().length > 0 && ownPrimary.length === 0) {
      const parsed = containerAliasesFor(obj.containerName);
      ownPrimary.push(parsed.primary);
      ownAliases.push(parsed.aliases);
    }

    const isRustImplName = languageId === "rust" && /^impl\b/.test(obj.name.trim());
    const { bareName, receiver } = isRustImplName
      ? { bareName: obj.name.trim(), receiver: undefined }
      : splitReceiverMethodName(obj.name);
    const entryPrimary = [...ownPrimary];
    const entryAliases = ownAliases.map((layer) => [...layer]);
    if (receiver !== undefined && receiver.length > 0) {
      entryPrimary.push(receiver);
      entryAliases.push([receiver, `(*${receiver})`, `(${receiver})`]);
    }

    const cursor = narrowAnySymbolCursor(
      uri,
      { rawName: obj.name, bareName, range, ...(selectionRange !== undefined ? { selectionRange } : {}) },
      lines,
      languageId,
    );
    const maxLineIdx = Math.max(0, lines.length - 1);
    const clampedStart = effectiveRangeStartLine0(range, lines, languageId, effEndLine0);
    const clampedEnd = Math.min(maxLineIdx, Math.max(clampedStart, effEndLine0));
    const defLine0 = Math.min(clampedEnd, Math.max(clampedStart, cursor.line));

    if (isImportOrReexportNode(lines, defLine0, clampedStart, languageId)) {
      continue;
    }

    const headLineRaw = lines[defLine0] ?? "";
    const isInlineChild =
      parentKind !== undefined &&
      clampedStart === clampedEnd &&
      range.start.line === defLine0 &&
      headLineRaw.slice(0, range.start.character).trim().length > 0;
    const headLineOverride = isInlineChild
      ? headLineRaw.slice(range.start.character, range.end.line === defLine0 ? range.end.character : undefined)
      : undefined;

    const outlineKind = mapOutlineSymbolKind({
      lspKind: obj.kind,
      kindScheme,
      rawName: obj.name,
      bareName,
      lines,
      defLine0,
      rangeStartLine0: clampedStart,
      rangeEndLine0: clampedEnd,
      selectionChar0: selectionRange?.start.character,
      languageId,
      parentKind,
      ...(headLineOverride !== undefined ? { headLineOverride } : {}),
    });
    const isCallable = isCallableOutlineKind(outlineKind);

    // Local variables/constants/fields inside a function body are never
    // addressable declarations (and must not hijack `:line` or shadow top-level names).
    if (!(insideCallable && LOCAL_ONLY_KINDS.has(outlineKind))) {
      out.push({
        rawName: obj.name,
        bareName,
        primaryContainers: entryPrimary,
        containerAliasLayers: entryAliases,
        range,
        effStartLine0: clampedStart,
        effEndLine0: clampedEnd,
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        lspKind: obj.kind,
        outlineKind,
        isCallable,
        insideCallable,
        depth,
        cursor: { uri: cursor.uri, line: defLine0, character: cursor.character },
        defLine0,
      });
    }

    if (Array.isArray(obj.children) && obj.children.length > 0) {
      const parsed = containerAliasesFor(obj.name);
      flattenAnySymbols(
        obj.children,
        uri,
        lines,
        kindScheme,
        languageId,
        outlineKind,
        insideCallable || isCallable,
        depth + 1,
        [...ownPrimary, parsed.primary],
        [...ownAliases, parsed.aliases],
        out,
      );
    }
  }
  return out;
}

function formatAnySymbolDisplayName(entry: FlattenedAnySymbol, languageId: string | undefined): string {
  if (entry.outlineKind === "impl") {
    return entry.rawName.trim();
  }
  if (entry.primaryContainers.length === 0) {
    return entry.bareName;
  }
  const sep = languageId === "rust" ? "::" : ".";
  return `${entry.primaryContainers.join(sep)}${sep}${entry.bareName}`;
}

function toResolvedSymbolTarget(entry: FlattenedAnySymbol, languageId: string | undefined): ResolvedSymbolTarget {
  return {
    symbol: formatAnySymbolDisplayName(entry, languageId),
    kind: entry.outlineKind,
    cursor: entry.cursor,
    defLine: entry.defLine0 + 1,
    rangeStartLine: entry.effStartLine0 + 1,
    rangeEndLine: entry.effEndLine0 + 1,
    isCallable: entry.isCallable,
  };
}

function collapseTsAssignedDuplicatesAny(
  candidates: ReadonlyArray<{ entry: FlattenedAnySymbol; resolved: ResolvedSymbolTarget }>,
  lines: readonly string[],
): Array<{ entry: FlattenedAnySymbol; resolved: ResolvedSymbolTarget }> {
  if (candidates.length <= 1) {
    return [...candidates];
  }
  const dropped = new Set<number>();
  const symbolOverride = new Map<number, string>();
  for (let a = 0; a < candidates.length; a++) {
    const outer = candidates[a];
    const lineIdx = outer.resolved.cursor.line;
    const lineText = lineIdx >= 0 && lineIdx < lines.length ? lines[lineIdx] : "";
    for (let b = 0; b < candidates.length; b++) {
      if (a === b) {
        continue;
      }
      const inner = candidates[b];
      if (
        inner.entry.bareName === outer.entry.bareName &&
        inner.resolved.cursor.line === lineIdx &&
        inner.resolved.cursor.character > outer.resolved.cursor.character &&
        inner.entry.range.start.line === outer.entry.range.start.line &&
        rawRangeContains(outer.entry.range, inner.entry.range)
      ) {
        const between = lineText.slice(outer.resolved.cursor.character, inner.resolved.cursor.character);
        if (/(?<![=!<>])=(?![=>])/.test(between)) {
          dropped.add(a);
          if (!symbolOverride.has(b)) {
            symbolOverride.set(b, outer.resolved.symbol);
          }
          break;
        }
      }
    }
  }
  const out: Array<{ entry: FlattenedAnySymbol; resolved: ResolvedSymbolTarget }> = [];
  for (let i = 0; i < candidates.length; i++) {
    if (dropped.has(i)) {
      continue;
    }
    const base = candidates[i];
    const override = symbolOverride.get(i);
    out.push(override !== undefined ? { entry: base.entry, resolved: { ...base.resolved, symbol: override } } : base);
  }
  return out;
}

/**
 * General symbol resolver for `c80 body`: resolves callables AND non-callable
 * declarations (`struct`, `enum`, `trait`, `interface`, `class`, `type`, `impl`,
 * `module`, top-level `const`/`var`) via `documentSymbols(uri)` with explicit
 * `kindScheme`.
 */
export async function resolveAnySymbolTarget(
  extractor: DocumentSymbolCapable,
  filePath: string,
  spec: CallableSpec,
  kindScheme: KindScheme = "lsp",
  languageId?: string,
): Promise<SymbolResolveResult> {
  const canonFile = canonicalRoot(filePath);
  const uri = pathToFileURL(canonFile).href;
  let rawText: string | undefined;
  try {
    rawText = fs.readFileSync(canonFile, "utf8");
  } catch {
    return { status: "not-found", message: `file not found: ${filePath}` };
  }
  const normalized = rawText.replace(/\r\n/g, "\n");
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.length === 0
      ? []
      : normalized.split("\n");

  let rawSymbols: unknown;
  try {
    rawSymbols = await extractor.documentSymbols(uri);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "not-found", message: `documentSymbols failed for ${filePath}: ${msg}` };
  }

  const allSymbols = flattenAnySymbols(rawSymbols, uri, lines, kindScheme, languageId);

  if (spec.kind === "line") {
    if (spec.line < 1 || spec.line > lines.length) {
      return {
        status: "not-found",
        message: `line ${spec.line} is out of range for ${filePath} (${lines.length} lines)`,
      };
    }
    const pairedAll = allSymbols.map((entry) => ({ entry, resolved: toResolvedSymbolTarget(entry, languageId) }));
    const exactPairs = pairedAll.filter((p) => p.resolved.defLine === spec.line);
    let exact =
      isTsLikeLanguage(languageId) && exactPairs.length > 1
        ? collapseTsAssignedDuplicatesAny(exactPairs, lines)
        : exactPairs;
    if (exact.length > 1) {
      const nonImpl = exact.filter((p) => p.entry.outlineKind !== "impl");
      if (nonImpl.length > 0 && nonImpl.length < exact.length) {
        exact = nonImpl;
      }
    }
    // Single-line container declarations (`pub enum Color { Red, Green }`,
    // `export interface Point { x: number; y: number }`) share `defLine` with
    // their inline members; select the unique enclosing container root while
    // keeping genuine same-line sibling declarations strictly ambiguous.
    if (exact.length > 1) {
      const minDepth = Math.min(...exact.map((p) => p.entry.depth));
      const roots = exact.filter((p) => p.entry.depth === minDepth);
      if (
        roots.length === 1 &&
        exact.every(
          (p) => p === roots[0] || (p.entry.depth > minDepth && rawRangeContains(roots[0].entry.range, p.entry.range)),
        )
      ) {
        exact = roots;
      }
    }
    if (exact.length === 1) {
      return { status: "ok", target: exact[0].resolved };
    }
    if (exact.length > 1) {
      return {
        status: "ambiguous",
        candidates: exact.map((p) => toCandidate(p.resolved.cursor)),
        message: `multiple symbols defined on ${filePath}:${spec.line}`,
      };
    }
    // Check attached doc/attribute/decorator trivia runs BEFORE enclosing
    // containers: LSP servers exclude doc comments from symbol ranges, so a
    // line in a method's doc would otherwise fall into its enclosing class or
    // refuse as not-found for top-level declarations.
    const attachPool = isTsLikeLanguage(languageId) ? collapseTsAssignedDuplicatesAny(pairedAll, lines) : pairedAll;
    const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
    const lineComments = languageId === "python" ? ["#"] : [];
    const attachedIdx = attachedCandidateIndex(
      attachPool.map((p) => ({ nameLine: p.entry.defLine0 })),
      getLine,
      spec.line - 1,
      lineComments,
    );
    if (attachedIdx >= 0) {
      return { status: "ok", target: attachPool[attachedIdx].resolved };
    }
    const enclosing = pairedAll
      .filter((p) => p.resolved.rangeStartLine <= spec.line && spec.line <= p.resolved.rangeEndLine)
      .sort(
        (a, b) =>
          a.resolved.rangeEndLine - a.resolved.rangeStartLine - (b.resolved.rangeEndLine - b.resolved.rangeStartLine) ||
          b.entry.depth - a.entry.depth ||
          Number(a.entry.outlineKind === "impl") - Number(b.entry.outlineKind === "impl"),
      );
    if (enclosing.length > 0) {
      return { status: "ok", target: enclosing[0].resolved };
    }
    return {
      status: "not-found",
      message: `no symbol found at ${filePath}:${spec.line}`,
    };
  }

  const trimmedSpec = spec.symbolSpec.trim();
  const isExplicitImpl = /^impl\b/.test(trimmedSpec);
  const parsed = splitQualifiedCallableSpec(trimmedSpec);

  const matched = allSymbols.filter((entry) => {
    if (entry.rawName.trim() === trimmedSpec) {
      return true;
    }
    if (isExplicitImpl) {
      return false;
    }
    if (parsed.containers.length === 0) {
      return entry.bareName === parsed.name;
    }
    return entry.bareName === parsed.name && matchesContainerSuffix(entry.containerAliasLayers, parsed.containers);
  });

  const dedup = new Map<string, { entry: FlattenedAnySymbol; resolved: ResolvedSymbolTarget }>();
  for (const entry of matched) {
    const resolved = toResolvedSymbolTarget(entry, languageId);
    const key = canonicalCursorKey(resolved.cursor);
    if (!dedup.has(key)) {
      dedup.set(key, { entry, resolved });
    }
  }
  const uniquePairs = [...dedup.values()];
  let surviving =
    isTsLikeLanguage(languageId) && uniquePairs.length > 1
      ? collapseTsAssignedDuplicatesAny(uniquePairs, lines)
      : uniquePairs;

  // Prefer non-local declarations over symbols nested inside a function body.
  if (surviving.length > 1) {
    const nonLocal = surviving.filter((p) => !p.entry.insideCallable);
    if (nonLocal.length > 0 && nonLocal.length < surviving.length) {
      surviving = nonLocal;
    }
  }

  // On bare queries, prefer top-level declarations over nested fields/methods
  // (top-level items have no container qualifier to disambiguate with), while
  // keeping genuine member-vs-member collisions (e.g. Alpha.run vs Beta.run)
  // strictly ambiguous when no top-level declaration matches.
  if (surviving.length > 1 && parsed.containers.length === 0 && !isExplicitImpl) {
    const topLevel = surviving.filter((p) => p.entry.primaryContainers.length === 0);
    if (topLevel.length > 0 && topLevel.length < surviving.length) {
      surviving = topLevel;
    }
  }

  // Narrow container-qualified queries by path specificity before refusing as
  // ambiguous: exact full-length primary path -> exact full-length alias path
  // -> primary-container suffix. This keeps top-level `Store::new` / `B.run`
  // unambiguous alongside nested `tests::Store::new` / `a.B.run` while
  // preserving ambiguity when only suffix matches exist (`mod_a::X::f` vs `mod_b::X::f`).
  if (surviving.length > 1 && parsed.containers.length > 0) {
    const exactPrimary = surviving.filter(
      (p) =>
        p.entry.primaryContainers.length === parsed.containers.length &&
        p.entry.primaryContainers.every((c, idx) => c === parsed.containers[idx]),
    );
    if (exactPrimary.length > 0 && exactPrimary.length < surviving.length) {
      surviving = exactPrimary;
    }
    if (surviving.length > 1) {
      const exactAlias = surviving.filter(
        (p) =>
          p.entry.containerAliasLayers.length === parsed.containers.length &&
          matchesContainerSuffix(p.entry.containerAliasLayers, parsed.containers),
      );
      if (exactAlias.length > 0 && exactAlias.length < surviving.length) {
        surviving = exactAlias;
      }
    }
    if (surviving.length > 1) {
      const primaryMatches = surviving.filter((p) =>
        matchesContainerSuffix(
          p.entry.primaryContainers.map((c) => [c]),
          parsed.containers,
        ),
      );
      if (primaryMatches.length > 0 && primaryMatches.length < surviving.length) {
        surviving = primaryMatches;
      }
    }
  }

  // For a bare Rust type name matching both `struct Foo` and `impl Foo`,
  // prefer the real type declaration instead of refusing as ambiguous.
  if (surviving.length > 1 && parsed.containers.length === 0 && !isExplicitImpl) {
    const nonImpl = surviving.filter((p) => p.entry.outlineKind !== "impl");
    if (nonImpl.length > 0 && nonImpl.length < surviving.length) {
      surviving = nonImpl;
    }
  }

  // Prefer non-field declarations (e.g. Rust `Config::timeout` getter method
  // colliding with struct field `Config.timeout`), while standalone field
  // queries with no colliding non-field still resolve cleanly.
  if (surviving.length > 1) {
    const nonField = surviving.filter((p) => p.entry.outlineKind !== "field");
    if (nonField.length > 0 && nonField.length < surviving.length) {
      surviving = nonField;
    }
  }

  if (surviving.length === 0) {
    return {
      status: "not-found",
      message: `no symbol named '${spec.symbolSpec}' found in ${filePath}`,
    };
  }
  if (surviving.length === 1) {
    return { status: "ok", target: surviving[0].resolved };
  }
  return {
    status: "ambiguous",
    candidates: surviving.map((p) => toCandidate(p.resolved.cursor)),
    message: `multiple declarations match '${spec.symbolSpec}' in ${filePath}`,
  };
}
