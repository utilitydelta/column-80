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
import { fileURLToPath } from "url";
import type { SourceCursor } from "../core/extraction";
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

  if (pool.length === 1) {
    return { status: "ok", cursor: pool[0] };
  }
  return { status: "ambiguous", candidates: pool.map(toCandidate) };
}
