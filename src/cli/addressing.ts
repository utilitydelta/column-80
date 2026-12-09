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
import { goLspSymbolRole, isPlainGoIdentifier, parseGoPackageClause } from "../core/goExtraction";
import { declarationHeadLine } from "../core/symbols";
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
        if (typeof ex.ensureOpen === "function") {
          await ex.ensureOpen(candidate.uri);
        }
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
function containerAliasesFor(rawName: string): { primary: string; aliases: string[] } {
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
function splitReceiverMethodName(rawName: string): { bareName: string; receiver?: string } {
  const trimmed = rawName.trim();
  const goRecv = /^\(\s*\*?\s*([^)]+)\s*\)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  if (goRecv !== null) {
    const { primary } = containerAliasesFor(goRecv[1]);
    return { bareName: goRecv[2], receiver: primary };
  }
  const dotted = /^([A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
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
}

function flattenCallables(
  raw: unknown,
  allowedKinds: ReadonlySet<number>,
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
      });
    }

    if (Array.isArray(obj.children) && obj.children.length > 0) {
      const parsed = containerAliasesFor(obj.name);
      flattenCallables(
        obj.children,
        allowedKinds,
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
  const nameHintLine = Math.min(lines.length - 1, Math.max(0, sel?.start.line ?? entry.range.end.line));
  const startLine = Math.min(nameHintLine, Math.max(0, entry.range.start.line));
  const headLine = declarationHeadLine(getLine, startLine, nameHintLine, lineComments);
  const scanEnd = Math.min(lines.length - 1, Math.max(headLine, sel?.end.line ?? entry.range.end.line));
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
  languageId: string | undefined,
): ResolvedCallableTarget {
  const cursor = narrowCallableCursor(uri, entry, lines, languageId);
  return {
    symbol: formatCallableDisplayName(entry, languageId),
    cursor,
    defLine: cursor.line + 1,
    rangeStartLine: entry.range.start.line + 1,
    rangeEndLine: entry.range.end.line + 1,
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

  const callables = flattenCallables(rawSymbols, callableKindsFor(kindScheme));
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
      const pairedAll = list.map((entry) => ({ entry, resolved: toResolvedTarget(uri, entry, lines, languageId) }));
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
      const varCandidates = flattenCallables(rawSymbols, variableCallableFallbackKindsFor(kindScheme)).filter(
        isJsFunctionEntry,
      );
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
    const varCandidates = flattenCallables(rawSymbols, variableCallableFallbackKindsFor(kindScheme)).filter(
      isJsFunctionEntry,
    );
    matched = matchEntries(varCandidates);
  }

  const dedup = new Map<string, { entry: FlattenedCallable; resolved: ResolvedCallableTarget }>();
  for (const entry of matched) {
    const resolved = toResolvedTarget(uri, entry, lines, languageId);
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
