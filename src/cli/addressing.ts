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
import { scanRustWrapperMacros, type RustWrapperMacroItem } from "./rustMacros";

export interface AmbiguousCandidate {
  file: string;
  line: number;
  character: number;
  label?: string;
  kind?: OutlineSymbolKind;
}

/** Default UTF-8 byte cap for `ambiguous-symbol` text summaries so single- and
 *  multi-target refusals stay beneath the 10 KB shell-truncation ceiling while
 *  `--json` continues to return the full `candidates[]` list. */
export const DEFAULT_AMBIGUOUS_SUMMARY_MAX_BYTES = 7_500;

/** Shell-safe UTF-8 byte ceiling used for multi-target ambiguous batches. */
export const AMBIGUOUS_BATCH_SHELL_SAFE_BYTES = 9_500;

/** Combined UTF-8 byte cap for ambiguous summaries in mixed batches that also
 *  contain resolved (`ok: true`) targets, reserving >= 75% of batch budget for
 *  valid results. */
export const MIXED_BATCH_AMBIGUOUS_SUMMARY_MAX_BYTES = 1_800;

export interface AmbiguousSummaryBudgetOptions {
  /** Number of resolved (`ok: true`) items in the same batch. When `> 0`,
   *  ambiguous summaries are bounded to a minority share so valid targets are
   *  not starved. */
  okCount?: number;
  /** Total items in the batch (resolved + failed). */
  totalItems?: number;
  /** Committed non-summary UTF-8 bytes (error wrappers, non-ambiguous error
   *  lines, `\n---\n` batch separators, and trailing newline). */
  overheadBytes?: number;
  /** Overall UTF-8 byte ceiling for the batch (defaults to 9,500 B when exact
   *  overhead/ceiling accounting is supplied). */
  maxTotalBytes?: number;
}

/** Compute the per-item byte cap for `formatCandidateSummary`.
 *  - `budgetTokens === 0` disables capping (`undefined`, unlimited).
 *  - Mixed batches (`okCount > 0`) bound combined ambiguous summaries to a
 *    minority share (`min(1_800, floor(effectiveTotalCap * 0.25))`), also
 *    bounded by remaining headroom above `overheadBytes`, so valid targets
 *    retain >= 75% of the batch budget.
 *  - Multi-target all-failed batches subtract `overheadBytes` from the
 *    effective batch ceiling and divide cleanly by `ambiguousCount` without a
 *    128 B floor so large batches cannot overflow the shell-truncation cap.
 *  - Single ambiguous targets keep a 128 B readable floor bounded by
 *    `DEFAULT_AMBIGUOUS_SUMMARY_MAX_BYTES` and explicit `--budget`. */
export function ambiguousSummaryMaxBytes(
  budgetTokens: number | undefined,
  ambiguousCount = 1,
  opts?: AmbiguousSummaryBudgetOptions,
): number | undefined {
  if (budgetTokens === 0) {
    return undefined;
  }
  const count = Math.max(1, Number.isFinite(ambiguousCount) ? Math.trunc(ambiguousCount) : 1);
  const okCount = Math.max(
    0,
    opts?.okCount !== undefined && Number.isFinite(opts.okCount) ? Math.trunc(opts.okCount) : 0,
  );
  const totalItems = Math.max(
    count + okCount,
    opts?.totalItems !== undefined && Number.isFinite(opts.totalItems) ? Math.trunc(opts.totalItems) : count + okCount,
  );
  const overheadBytes = Math.max(
    0,
    opts?.overheadBytes !== undefined && Number.isFinite(opts.overheadBytes) ? Math.trunc(opts.overheadBytes) : 0,
  );
  const budgetBytes =
    budgetTokens !== undefined && Number.isFinite(budgetTokens) && budgetTokens > 0
      ? Math.trunc(budgetTokens * 4)
      : undefined;
  const explicitMaxTotal =
    opts?.maxTotalBytes !== undefined && Number.isFinite(opts.maxTotalBytes)
      ? Math.max(0, Math.trunc(opts.maxTotalBytes))
      : undefined;

  if (okCount > 0) {
    const baseCap = explicitMaxTotal ?? AMBIGUOUS_BATCH_SHELL_SAFE_BYTES;
    const effectiveTotalCap = budgetBytes !== undefined ? Math.min(baseCap, budgetBytes) : baseCap;
    const minorityShare = Math.min(
      MIXED_BATCH_AMBIGUOUS_SUMMARY_MAX_BYTES,
      Math.floor(effectiveTotalCap * 0.25),
    );
    const headroom = Math.max(0, effectiveTotalCap - overheadBytes);
    return Math.floor(Math.min(minorityShare, headroom) / count);
  }

  const hasExactAccounting = opts?.overheadBytes !== undefined || opts?.maxTotalBytes !== undefined;
  if (totalItems > 1 || count > 1) {
    const rawCap =
      explicitMaxTotal ??
      (hasExactAccounting ? AMBIGUOUS_BATCH_SHELL_SAFE_BYTES : DEFAULT_AMBIGUOUS_SUMMARY_MAX_BYTES);
    const effectiveCap = budgetBytes !== undefined ? Math.min(rawCap, budgetBytes) : rawCap;
    const headroom = Math.max(0, effectiveCap - overheadBytes);
    return Math.floor(headroom / count);
  }

  const singleCap =
    budgetBytes !== undefined
      ? Math.min(DEFAULT_AMBIGUOUS_SUMMARY_MAX_BYTES, Math.max(128, budgetBytes))
      : DEFAULT_AMBIGUOUS_SUMMARY_MAX_BYTES;
  if (hasExactAccounting) {
    const rawCap = explicitMaxTotal ?? AMBIGUOUS_BATCH_SHELL_SAFE_BYTES;
    const headroom = Math.max(0, rawCap - overheadBytes);
    return Math.min(singleCap, headroom);
  }
  return singleCap;
}

export function formatCandidateSummary(candidates: readonly AmbiguousCandidate[], maxBytes?: number): string {
  const entries = candidates.map((c) => {
    const loc = `${c.file}:${c.line}`;
    const kindTag = c.kind !== undefined && c.kind.length > 0 ? ` [${c.kind}]` : "";
    const labelTag = c.label !== undefined && c.label.length > 0 ? ` (${c.label})` : "";
    return `${loc}${kindTag}${labelTag}`;
  });
  const full = entries.join(", ");
  if (maxBytes === undefined || maxBytes === Infinity) {
    return full;
  }
  // Zero/non-positive (or NaN) byte cap means zero headroom: suppress the text
  // summary cleanly instead of falling back to the uncapped list.
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return "";
  }
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }
  const kept: string[] = [];
  let keptBytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const entryBytes = Buffer.byteLength(entry, "utf8");
    const sepBytes = kept.length > 0 ? 2 : 0;
    const remaining = entries.length - (i + 1);
    const suffix = remaining > 0 ? `, ... (+${remaining} more)` : "";
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    if (keptBytes + sepBytes + entryBytes + suffixBytes > maxBytes) {
      break;
    }
    kept.push(entry);
    keptBytes += sepBytes + entryBytes;
  }
  if (kept.length === 0) {
    const suffix = `... (+${entries.length} more)`;
    if (Buffer.byteLength(suffix, "utf8") <= maxBytes) {
      return suffix;
    }
    const compact = `+${entries.length} more`;
    return Buffer.byteLength(compact, "utf8") <= maxBytes ? compact : "";
  }
  const omitted = entries.length - kept.length;
  return omitted > 0 ? `${kept.join(", ")}, ... (+${omitted} more)` : kept.join(", ");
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

export function canonicalCursorKey(cursor: SourceCursor): string {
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

export function lspTypeKindToOutlineKind(lspKind: number, languageId?: string): OutlineSymbolKind | undefined {
  switch (lspKind) {
    case 2:
      return "module";
    case 5:
      return languageId === "go" ? "type" : "class";
    case 10:
      return "enum";
    case 11:
      return languageId === "rust" ? "trait" : "interface";
    case 23:
      return "struct";
    case 26:
      return "type";
    default:
      return undefined;
  }
}

/** Resolve the `OutlineSymbolKind` of a type candidate cursor from raw LSP
 *  `textDocument/documentSymbol` output (hierarchical `DocumentSymbol[]` or
 *  flat `SymbolInformation[]`). Prefers exact `selectionRange.start` matches,
 *  falling back to same-line or enclosing `range` with matching `typeName`. */
export function findDocumentSymbolTypeKind(
  rawSymbols: unknown,
  cursor: SourceCursor,
  typeName: string,
  languageId: string,
): OutlineSymbolKind | undefined {
  if (!Array.isArray(rawSymbols)) {
    return undefined;
  }
  let bestKind: OutlineSymbolKind | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  let bestSpan = Number.POSITIVE_INFINITY;

  const visit = (node: unknown): void => {
    if (node === null || typeof node !== "object") {
      return;
    }
    const sym = node as {
      name?: unknown;
      kind?: unknown;
      range?: { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } };
      selectionRange?: { start?: { line?: unknown; character?: unknown } };
      location?: { range?: { start?: { line?: unknown; character?: unknown }; end?: { line?: unknown; character?: unknown } } };
      children?: unknown;
    };
    const outlineKind = typeof sym.kind === "number" ? lspTypeKindToOutlineKind(sym.kind, languageId) : undefined;
    if (outlineKind !== undefined) {
      const range = sym.range ?? sym.location?.range;
      const selStart = sym.selectionRange?.start ?? range?.start;
      const selLine = typeof selStart?.line === "number" ? selStart.line : undefined;
      const selChar = typeof selStart?.character === "number" ? selStart.character : undefined;
      const startLine = typeof range?.start?.line === "number" ? range.start.line : selLine;
      const endLine = typeof range?.end?.line === "number" ? range.end.line : startLine;
      const span = startLine !== undefined && endLine !== undefined ? Math.max(0, endLine - startLine) : Number.POSITIVE_INFINITY;
      const nameMatches = typeof sym.name === "string" && sym.name === typeName;

      let rank = Number.POSITIVE_INFINITY;
      if (selLine === cursor.line && selChar === cursor.character) {
        rank = nameMatches ? 0 : 1;
      } else if (selLine === cursor.line && nameMatches) {
        rank = 2;
      } else if (startLine !== undefined && endLine !== undefined && startLine <= cursor.line && cursor.line <= endLine && nameMatches) {
        rank = 3;
      } else if (selLine === cursor.line) {
        rank = 4;
      }
      if (rank < bestRank || (rank === bestRank && span < bestSpan)) {
        bestRank = rank;
        bestSpan = span;
        bestKind = outlineKind;
      }
    }
    if (Array.isArray(sym.children)) {
      for (const child of sym.children) {
        visit(child);
      }
    }
  };

  for (const item of rawSymbols) {
    visit(item);
  }
  return bestKind;
}

export function hasSameFileAndLabelCollision(candidates: readonly AmbiguousCandidate[]): boolean {
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!c.label) {
      continue;
    }
    const key = `${c.file}\u0000${c.label}`;
    if (seen.has(key)) {
      return true;
    }
    seen.add(key);
  }
  return false;
}

function toCandidate(cursor: SourceCursor, label?: string, kind?: OutlineSymbolKind): AmbiguousCandidate {
  let file = cursor.uri;
  try {
    file = canonicalRoot(fileURLToPath(cursor.uri));
  } catch {
    // keep raw URI if unparseable
  }
  return {
    file,
    line: cursor.line + 1,
    character: cursor.character,
    ...(label !== undefined && label.length > 0 ? { label } : {}),
    ...(kind !== undefined ? { kind } : {}),
  };
}

function collectExactRustMatches(
  raw: unknown,
  name: string,
  fileCache: Map<string, string[] | undefined>,
  kindByKey?: Map<string, OutlineSymbolKind>,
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
    if (kindByKey !== undefined) {
      const mapped = lspTypeKindToOutlineKind(item.kind, "rust");
      if (mapped !== undefined) {
        kindByKey.set(canonicalCursorKey(narrowed), mapped);
      }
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
  workspaceRoot?: string,
): Promise<TypeResolveResult> {
  const fileCache = new Map<string, string[] | undefined>();
  const kindByKey = new Map<string, OutlineSymbolKind>();
  let all: SourceCursor[] = [];
  try {
    all = collectExactRustMatches(await ex.workspaceSymbols(name), name, fileCache, kindByKey);
  } catch {
    return { status: "not-found" };
  }
  if (all.length === 0 && !name.endsWith("*")) {
    try {
      all = collectExactRustMatches(await ex.workspaceSymbols(`${name}*`), name, fileCache, kindByKey);
    } catch {
      return { status: "not-found" };
    }
  }
  if (all.length === 0) {
    return { status: "not-found" };
  }
  const targetIsDir = targetFile !== undefined && isExistingDirectory(canonicalRoot(targetFile));
  const workspace = all.filter((c) => !isRustExternalUri(c.uri));
  let pool = preferWorkspaceScopeCandidates(
    workspace.length > 0 ? workspace : all,
    workspaceRoot,
    targetFile,
  );
  if (
    !targetIsDir &&
    pool.length === 1 &&
    (typeof ex.definition !== "function" ||
      isRustTypeDeclAt(pool[0], name, fileCache) ||
      isRustAliasDeclAt(pool[0], name, fileCache))
  ) {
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
        const origKind = kindByKey.get(canonicalCursorKey(candidate));
        if (origKind !== undefined) {
          kindByKey.set(canonicalCursorKey(representative), origKind);
        }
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

  pool = preferWorkspaceScopeCandidates(pool, workspaceRoot, targetFile);
  return disambiguateCandidatesByFile(pool, targetFile, readTextSafe, kindByKey);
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
  const prefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  return childPath === rootDir || childPath.startsWith(prefix);
}

/** Prefer candidates inside `workspaceRoot` (`--root`) ahead of out-of-root
 *  local path dependencies or sibling modules. Bypassed when `targetFile`
 *  explicitly targets a path outside `workspaceRoot`; returns `cursors`
 *  unchanged when zero or all candidates lie inside `workspaceRoot`. */
export function preferWorkspaceScopeCandidates(
  cursors: readonly SourceCursor[],
  workspaceRoot?: string,
  targetFile?: string,
): SourceCursor[] {
  if (cursors.length <= 1 || workspaceRoot === undefined || workspaceRoot.length === 0) {
    return [...cursors];
  }
  const canonWs = canonicalRoot(workspaceRoot);
  if (targetFile !== undefined && targetFile.length > 0) {
    if (!isSameOrInsideDir(canonicalRoot(targetFile), canonWs)) {
      return [...cursors];
    }
  }
  const inWs = cursors.filter((c) => isSameOrInsideDir(canonicalFileForUri(c.uri), canonWs));
  if (inWs.length > 0 && inWs.length < cursors.length) {
    return inWs;
  }
  return [...cursors];
}

function isGoVendoredPath(filePath: string, canonRoot: string): boolean {
  const rel = path.relative(canonRoot, filePath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  return rel.split(path.sep).includes("vendor");
}

function isExistingDirectory(p: string | undefined): boolean {
  if (p === undefined || p.length === 0) {
    return false;
  }
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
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
  const targetIsDir = isExistingDirectory(canonTarget);
  const targetDir = canonTarget !== undefined ? (targetIsDir ? canonTarget : path.dirname(canonTarget)) : undefined;
  const matchesTargetScope = (filePath: string): boolean =>
    canonTarget !== undefined &&
    (targetIsDir
      ? isSameOrInsideDir(filePath, canonTarget)
      : filePath === canonTarget || path.dirname(filePath) === targetDir);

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
  kindByKey?: ReadonlyMap<string, OutlineSymbolKind>,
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
  if (targetFile !== undefined && targetFile.length > 0) {
    const canonTarget = canonicalRoot(targetFile);
    if (isExistingDirectory(canonTarget)) {
      const inDir = pool.filter((c) => isSameOrInsideDir(canonicalFileForUri(c.uri), canonTarget));
      if (inDir.length === 0) {
        return { status: "not-found" };
      }
      if (inDir.length === 1) {
        return { status: "ok", cursor: inDir[0] };
      }
      return {
        status: "ambiguous",
        candidates: inDir.map((c) => toCandidate(c, undefined, kindByKey?.get(canonicalCursorKey(c)))),
      };
    }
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
  return {
    status: "ambiguous",
    candidates: pool.map((c) => toCandidate(c, undefined, kindByKey?.get(canonicalCursorKey(c)))),
  };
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
  kindByKey?: Map<string, OutlineSymbolKind>,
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
    if (kindByKey !== undefined && !kindByKey.has(key) && typeof item.kind === "number") {
      const outlineKind = lspTypeKindToOutlineKind(item.kind, "go");
      if (outlineKind !== undefined) {
        kindByKey.set(key, outlineKind);
      }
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
  workspaceRoot?: string,
): Promise<TypeResolveResult> {
  const { qualifier, bareName } = parseGoQualifiedTypeName(name);
  const targetOutsideProject =
    targetFile !== undefined &&
    targetFile.length > 0 &&
    projectRoot !== undefined &&
    projectRoot.length > 0 &&
    !isSameOrInsideDir(canonicalRoot(targetFile), canonicalRoot(projectRoot));
  const filterProjectRoot = targetOutsideProject ? undefined : projectRoot;
  const allowVendored =
    targetFile !== undefined &&
    targetFile.length > 0 &&
    filterProjectRoot !== undefined &&
    filterProjectRoot.length > 0 &&
    isGoVendoredPath(canonicalRoot(targetFile), canonicalRoot(filterProjectRoot));
  const kindByKey = new Map<string, OutlineSymbolKind>();
  let candidates: SourceCursor[] = [];
  try {
    candidates = extractGoTypeCandidates(
      await ex.workspaceSymbols(name),
      name,
      filterProjectRoot,
      readTextSafe,
      allowVendored,
      kindByKey,
    );
  } catch {
    return { status: "not-found" };
  }
  if (qualifier !== undefined && candidates.length === 0) {
    try {
      candidates = extractGoTypeCandidates(
        await ex.workspaceSymbols(bareName),
        name,
        filterProjectRoot,
        readTextSafe,
        allowVendored,
        kindByKey,
      );
    } catch {
      return { status: "not-found" };
    }
  }
  candidates = preferWorkspaceScopeCandidates(candidates, workspaceRoot, targetFile);
  return disambiguateCandidatesByFile(candidates, targetFile, undefined, kindByKey);
}

// ---------------------------------------------------------------------------
// C# / Roslyn symbol normalization and workspace type resolution
// ---------------------------------------------------------------------------

// LSP SymbolKind values for C# type declarations: Class(5), Enum(10),
// Interface(11), Struct(23). Excludes Namespace(3), Method(6), Property(7),
// Field(8), Constructor(9), EnumMember(22).
const CSHARP_TYPE_KINDS = new Set([5, 10, 11, 23]);

export interface ParsedCSharpSymbolName {
  /** Bare symbol identifier with top-level `<...>`, `(...)`, and `: Type` stripped. */
  bareName: string;
  /** Whitespace-normalized trailing generic type-parameter list (e.g. `<T>`, `<T, U>`), when present. */
  typeParams?: string;
  /** Whitespace-normalized parameter list including parens, e.g. `(int)` or `(System.ReadOnlySpan<byte>)`. */
  paramList?: string;
  /** Overload-disambiguated name (`bareName + paramList` when params present, else `bareName`). */
  overloadName: string;
  /** Display signature label preserved for overload ambiguity refusals. */
  signatureLabel: string;
}

const CSHARP_OPERATOR_TOKENS = [
  ">>>=",
  ">>>",
  "<<=",
  ">>=",
  "<<",
  ">>",
  "<=",
  ">=",
  "==",
  "!=",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "&",
  "|",
  "^",
  "!",
  "~",
  "<",
  ">",
];

/** If `text` at `pos` begins a C# `operator [checked] <op>` token whose
 *  operator symbol is punctuation (such as `operator <`, `operator <=`,
 *  `operator <<`, `operator <<=`, `operator >>>`, `operator +`), return the
 *  index right after the operator token; otherwise return -1. Conversion
 *  operators (`operator List<int>`) return -1 so generic `<...>` stays balanced. */
export function matchCSharpOperatorTokenEnd(text: string, pos: number): number {
  if (!text.startsWith("operator", pos)) {
    return -1;
  }
  if (pos > 0 && /[A-Za-z0-9_$]/.test(text[pos - 1])) {
    return -1;
  }
  let k = pos + 8;
  const afterKeyword = text[k] ?? "";
  if (/[A-Za-z0-9_$]/.test(afterKeyword)) {
    return -1;
  }
  while (k < text.length && /\s/.test(text[k])) {
    k += 1;
  }
  if (text.startsWith("checked", k) && !/[A-Za-z0-9_$]/.test(text[k + 7] ?? "")) {
    k += 7;
    while (k < text.length && /\s/.test(text[k])) {
      k += 1;
    }
  }
  if (text.startsWith("=>", k)) {
    return -1;
  }
  for (const op of CSHARP_OPERATOR_TOKENS) {
    if (text.startsWith(op, k)) {
      return k + op.length;
    }
  }
  return -1;
}

type CSharpInterpolationMode = "regular" | "verbatim" | "raw";

/** Scan a C# interpolation format clause (`:format`) starting immediately after
 *  `:`, where `/*`, `//`, `'`, and escaped quotes are raw format text rather
 *  than C# code, stopping at the matching closing brace(s) or terminator. */
function skipCSharpInterpolationFormatClause(
  text: string,
  startIdx: number,
  closeBraces: number,
  mode: CSharpInterpolationMode,
): number {
  let i = startIdx;
  const n = text.length;
  if (mode === "raw") {
    while (i < n) {
      if (text[i] === "}") {
        let count = 0;
        while (i + count < n && text[i + count] === "}") {
          count += 1;
        }
        if (count >= closeBraces) {
          return i + closeBraces;
        }
        i += count;
        continue;
      }
      i += 1;
    }
    return n;
  }
  if (mode === "verbatim") {
    while (i < n) {
      const ch = text[i];
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 2;
          continue;
        }
        return i;
      }
      if (ch === "}") {
        return i + 1;
      }
      i += 1;
    }
    return n;
  }
  while (i < n) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "}") {
      return i + 1;
    }
    if (ch === '"' || ch === "\n") {
      return i;
    }
    i += 1;
  }
  return n;
}

/** Skip a C# interpolation hole `{...}` starting right after the opening
 *  `closeBraces` `{` tokens, tracking nested braces, comments, strings, and
 *  depth-0 `:format` clauses. */
function skipCSharpInterpolationHole(
  text: string,
  startIdx: number,
  closeBraces: number,
  mode: CSharpInterpolationMode,
): number {
  let i = startIdx;
  const n = text.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    const nestedStr = skipCSharpStringOrChar(text, i);
    if (nestedStr >= 0) {
      i = nestedStr;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && ch === ":") {
      if (next === ":") {
        i += 2;
        continue;
      }
      return skipCSharpInterpolationFormatClause(text, i + 1, closeBraces, mode);
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth -= 1;
      } else if (parenDepth === 0 && bracketDepth === 0) {
        let count = 0;
        while (i + count < n && text[i + count] === "}") {
          count += 1;
        }
        if (count >= closeBraces) {
          return i + closeBraces;
        }
        i += count;
        continue;
      }
    }
    i += 1;
  }
  return n;
}

/** If `text[pos]` begins a C# string or char literal (`"..."`, `'...'`,
 *  `@"..."`, `$"..."`, `$@"..."`, `@$"..."`, `"""..."""`, `$$"""..."""`),
 *  return the index immediately past its closing delimiter (or `text.length`
 *  when unclosed). Returns -1 when `text[pos]` does not start a literal. */
export function skipCSharpStringOrChar(text: string, pos: number): number {
  const n = text.length;
  if (pos < 0 || pos >= n) {
    return -1;
  }
  const c = text[pos];
  const next = text[pos + 1] ?? "";

  // Raw string literal (`"""..."""`, optionally prefixed with `$+`).
  if (c === '"' || c === "$") {
    let k = pos;
    while (k < n && text[k] === "$") {
      k += 1;
    }
    const dollarCount = k - pos;
    let q = 0;
    while (k + q < n && text[k + q] === '"') {
      q += 1;
    }
    if (q >= 3) {
      let i = k + q;
      while (i < n) {
        if (dollarCount > 0 && text[i] === "{") {
          let openB = 0;
          while (i + openB < n && text[i + openB] === "{") {
            openB += 1;
          }
          if (openB >= dollarCount) {
            i = skipCSharpInterpolationHole(text, i + openB, dollarCount, "raw");
            continue;
          }
          i += openB;
          continue;
        }
        if (text[i] === '"') {
          let closeQ = 0;
          while (i + closeQ < n && text[i + closeQ] === '"') {
            closeQ += 1;
          }
          if (closeQ >= q) {
            return i + closeQ;
          }
          i += closeQ;
          continue;
        }
        i += 1;
      }
      return n;
    }
  }

  // Verbatim string literal (`@"..."`, `$@"..."`, `@$"..."`).
  const isPlainVerbatim = c === "@" && next === '"';
  const isInterpVerbatim =
    (c === "$" && next === "@" && text[pos + 2] === '"') ||
    (c === "@" && next === "$" && text[pos + 2] === '"');
  if (isPlainVerbatim || isInterpVerbatim) {
    let i = pos + (isPlainVerbatim ? 2 : 3);
    while (i < n) {
      if (isInterpVerbatim && text[i] === "{") {
        if (text[i + 1] === "{") {
          i += 2;
          continue;
        }
        i = skipCSharpInterpolationHole(text, i + 1, 1, "verbatim");
        continue;
      }
      if (isInterpVerbatim && text[i] === "}" && text[i + 1] === "}") {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        if (text[i + 1] === '"') {
          i += 2;
          continue;
        }
        return i + 1;
      }
      i += 1;
    }
    return n;
  }

  // Regular interpolated string (`$"..."`).
  if (c === "$" && next === '"') {
    let i = pos + 2;
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "{") {
        if (text[i + 1] === "{") {
          i += 2;
          continue;
        }
        i = skipCSharpInterpolationHole(text, i + 1, 1, "regular");
        continue;
      }
      if (ch === "}" && text[i + 1] === "}") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        return i + 1;
      }
      if (ch === "\n") {
        return i;
      }
      i += 1;
    }
    return n;
  }

  // Regular string or char literal (`"..."` / `'...'`).
  if (c === '"' || c === "'") {
    let i = pos + 1;
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === c) {
        return i + 1;
      }
      if (ch === "\n") {
        return i;
      }
      i += 1;
    }
    return n;
  }

  return -1;
}

/** Strip a trailing C# `// ...` line comment while preserving `//` inside
 *  regular, verbatim, interpolated, raw strings, char literals, and `/* ... *\/`
 *  inline comments. */
export function stripCSharpLineComment(line: string): string {
  const n = line.length;
  let i = 0;
  while (i < n) {
    const strEnd = skipCSharpStringOrChar(line, i);
    if (strEnd >= 0) {
      i = strEnd;
      continue;
    }
    if (line[i] === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        return line;
      }
      i = end + 2;
      continue;
    }
    if (line[i] === "/" && line[i + 1] === "/") {
      return line.slice(0, i).trimEnd();
    }
    i += 1;
  }
  return line;
}

/** True for LSP/VS Code SymbolKind.Operator (LSP 25 / VS Code 24). */
export function isCSharpOperatorKind(lspKind: number, kindScheme: KindScheme): boolean {
  return (kindScheme === "lsp" ? lspKind : lspKind + 1) === 25;
}

/** True for C# implicit/explicit conversion operator names. */
export function isCSharpConversionOperatorName(bareName: string): boolean {
  return /^(?:implicit|explicit)\s+operator\b/.test(bareName);
}

/** True for LSP/VS Code SymbolKinds where Roslyn anchors `DocumentSymbol.range`
 *  at `VariableDeclaratorSyntax` (identifier token) rather than the enclosing
 *  field/const/event declaration modifiers: Field(8), Constant(14), Event(24). */
export function isCSharpDeclaratorKind(lspKind: number, kindScheme: KindScheme): boolean {
  const k = kindScheme === "lsp" ? lspKind : lspKind + 1;
  return k === 8 || k === 14 || k === 24;
}

export interface CSharpDeclaratorContext {
  isInlineChild: boolean;
  headLine: string;
  visibilityLine: string;
}

export interface CSharpMultiLineDeclaratorContext extends CSharpDeclaratorContext {
  declStartLine0: number;
  fullHeader: string;
}

const MAX_CS_DECL_BACK_LINES = 16;

function scanCSharpDeclaratorPrefix(prefix: string): {
  lastStatementBoundary: number;
  lastTopLevelComma: number;
} {
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let initBrace = 0;
  let seenAssign = false;
  let lastStatementBoundary = -1;
  let lastTopLevelComma = -1;

  for (let i = 0; i < prefix.length; i++) {
    const strEnd = skipCSharpStringOrChar(prefix, i);
    if (strEnd >= 0) {
      i = strEnd - 1;
      continue;
    }
    const ch = prefix[i];
    const next = prefix[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = prefix.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      i = nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = prefix.indexOf("*/", i + 2);
      if (end < 0) {
        break;
      }
      i = end + 1;
      continue;
    }
    if (initBrace > 0) {
      if (ch === "{") {
        initBrace += 1;
      } else if (ch === "}") {
        initBrace -= 1;
      }
      continue;
    }
    if (ch === "=" && next === ">") {
      if (paren === 0 && bracket === 0) {
        angle = 0;
      }
      i += 1;
      continue;
    }
    if (ch === "(") {
      paren += 1;
    } else if (ch === ")" && paren > 0) {
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (ch === "<" && paren === 0 && bracket === 0) {
      if (!seenAssign || /[A-Za-z0-9_]/.test(prefix[i - 1] ?? "")) {
        angle += 1;
      }
    } else if (ch === ">" && angle > 0 && paren === 0 && bracket === 0) {
      angle -= 1;
    } else if (paren === 0 && bracket === 0) {
      if (ch === ";" || ch === "{" || ch === "}") {
        angle = 0;
        if (ch === "{") {
          if (seenAssign) {
            initBrace = 1;
          } else {
            lastStatementBoundary = i;
          }
        } else {
          lastStatementBoundary = i;
          seenAssign = false;
        }
      } else if (angle === 0) {
        if (ch === "=") {
          const prev = i > 0 ? prefix[i - 1] : "";
          if (next === "=") {
            i += 1;
          } else if (prev !== "!" && prev !== "<" && prev !== ">" && prev !== "=") {
            seenAssign = true;
          }
        } else if (ch === ",") {
          lastTopLevelComma = i;
          seenAssign = false;
        }
      }
    }
  }

  return { lastStatementBoundary, lastTopLevelComma };
}

function normalizeCSharpDeclaratorHeader(raw: string): string {
  const collapsed = raw
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\s+,/g, ",")
    .trim();
  let out = "";
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < collapsed.length; i++) {
    const strEnd = skipCSharpStringOrChar(collapsed, i);
    if (strEnd >= 0) {
      out += collapsed.slice(i, strEnd);
      i = strEnd - 1;
      continue;
    }
    const ch = collapsed[i];
    if (paren === 0 && bracket === 0 && angle === 0 && ch === "=") {
      out += collapsed.slice(i);
      break;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "<") {
      angle += 1;
      out += "<";
      while (i + 1 < collapsed.length && collapsed[i + 1] === " ") {
        i += 1;
      }
      continue;
    } else if (ch === ">" && angle > 0) {
      angle -= 1;
      if (out.endsWith(" ")) {
        out = out.slice(0, -1);
      }
      out += ">";
      continue;
    }
    out += ch;
  }
  return out.trim();
}

function inspectCSharpLineForBackWalk(line: string): {
  codeText: string;
  hasUnmatchedBlockCommentClose: boolean;
  unmatchedCloseBrackets: number;
  braces: Array<"{" | "}">;
} {
  let code = "";
  let bracketDepth = 0;
  let unmatchedCloseBrackets = 0;
  let hasUnmatchedBlockCommentClose = false;
  const braces: Array<"{" | "}"> = [];
  const n = line.length;
  for (let i = 0; i < n; i++) {
    const strEnd = skipCSharpStringOrChar(line, i);
    if (strEnd >= 0) {
      code += line.slice(i, strEnd);
      i = strEnd - 1;
      continue;
    }
    const ch = line[i];
    const next = line[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      break;
    }
    if (ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        hasUnmatchedBlockCommentClose = true;
        break;
      }
      code += " ";
      i = end + 1;
      continue;
    }
    if (ch === "*" && next === "/") {
      hasUnmatchedBlockCommentClose = true;
      break;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
      else unmatchedCloseBrackets += 1;
    } else if (ch === "{" || ch === "}") {
      braces.push(ch);
    }
    code += ch;
  }
  return {
    codeText: code.trim(),
    hasUnmatchedBlockCommentClose,
    unmatchedCloseBrackets,
    braces,
  };
}

/** Determine whether a single-line C# field/const/event whose Roslyn range
 *  starts after column 0 shares its line with an enclosing `{` or prior sibling
 *  `;`/`,`, or is a standalone declaration whose modifiers/type precede the
 *  declarator span. */
export function resolveCSharpDeclaratorContext(
  fullHeadLine: string,
  rangeStartChar: number,
  rangeEndChar: number | undefined,
): CSharpDeclaratorContext {
  const prefix = fullHeadLine.slice(0, rangeStartChar);
  const { lastStatementBoundary, lastTopLevelComma } = scanCSharpDeclaratorPrefix(prefix);

  if (lastStatementBoundary < 0 && lastTopLevelComma < 0) {
    return { isInlineChild: false, headLine: fullHeadLine, visibilityLine: fullHeadLine };
  }

  const stmtStart = lastStatementBoundary + 1;
  if (lastTopLevelComma > lastStatementBoundary) {
    return {
      isInlineChild: true,
      headLine: fullHeadLine.slice(rangeStartChar, rangeEndChar).trim(),
      visibilityLine: fullHeadLine.slice(stmtStart).trim(),
    };
  }

  const endCol =
    rangeEndChar !== undefined && fullHeadLine[rangeEndChar] === ";" ? rangeEndChar + 1 : rangeEndChar;
  const declSlice = fullHeadLine.slice(stmtStart, endCol).trim();
  return {
    isInlineChild: true,
    headLine: declSlice,
    visibilityLine: declSlice,
  };
}

/** Multi-line aware C# field/const/event declarator context resolver: walks
 *  backward up to 16 lines across wrapped modifiers, generic type arguments,
 *  and multi-declarator continuations (stopping at prior statement boundaries,
 *  standalone `[Attribute]` lines, comments, directives, and blank lines). */
export function resolveCSharpDeclaratorContextInLines(
  lines: readonly string[],
  defLine0: number,
  rangeStartChar: number,
  rangeEndChar: number | undefined,
): CSharpMultiLineDeclaratorContext {
  const fullHeadLine = lines[defLine0] ?? "";
  const sameLinePrefix = fullHeadLine.slice(0, rangeStartChar);
  const sameLineScan = scanCSharpDeclaratorPrefix(sameLinePrefix);

  // If the declarator's own line already contains a top-level statement boundary
  // (`{`, `}`, `;` outside initializer braces), the declaration definitely begins
  // on `defLine0`.
  if (sameLineScan.lastStatementBoundary >= 0) {
    const single = resolveCSharpDeclaratorContext(fullHeadLine, rangeStartChar, rangeEndChar);
    return {
      ...single,
      declStartLine0: defLine0,
      fullHeader: single.headLine,
    };
  }

  // Track unmatched closing braces on `sameLinePrefix` so multi-line brace
  // initializers (`ArrA = {\n 1\n }, ArrB = { 3 };`) stay open during back-walk.
  let backBraceDepth = 0;
  const defPrefixInfo = inspectCSharpLineForBackWalk(sameLinePrefix);
  for (let b = defPrefixInfo.braces.length - 1; b >= 0; b--) {
    if (defPrefixInfo.braces[b] === "}") {
      backBraceDepth += 1;
    } else if (backBraceDepth > 0) {
      backBraceDepth -= 1;
    }
  }

  let windowStart0 = defLine0;
  const minLine0 = Math.max(0, defLine0 - MAX_CS_DECL_BACK_LINES);
  for (let l = defLine0 - 1; l >= minLine0; l--) {
    const raw = lines[l] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      break;
    }
    const info = inspectCSharpLineForBackWalk(raw);
    if (info.hasUnmatchedBlockCommentClose || info.codeText.length === 0) {
      break;
    }
    if (backBraceDepth === 0) {
      if (info.unmatchedCloseBrackets > 0 || stripLeadingCSharpAttributes(info.codeText).length === 0) {
        break;
      }
      if (info.codeText.endsWith(";") || info.codeText.endsWith("{") || info.codeText.endsWith("}")) {
        break;
      }
    }
    for (let b = info.braces.length - 1; b >= 0; b--) {
      if (info.braces[b] === "}") {
        backBraceDepth += 1;
      } else if (backBraceDepth > 0) {
        backBraceDepth -= 1;
      }
    }
    windowStart0 = l;
  }

  if (windowStart0 === defLine0) {
    const single = resolveCSharpDeclaratorContext(fullHeadLine, rangeStartChar, rangeEndChar);
    return {
      ...single,
      declStartLine0: defLine0,
      fullHeader: single.headLine,
    };
  }

  const prefixParts: string[] = [];
  for (let l = windowStart0; l < defLine0; l++) {
    prefixParts.push(lines[l] ?? "");
  }
  prefixParts.push(sameLinePrefix);
  const prefix = prefixParts.join("\n");
  const { lastStatementBoundary, lastTopLevelComma } = scanCSharpDeclaratorPrefix(prefix);
  const stmtStartOffset = lastStatementBoundary + 1;

  let firstTokenOffset = stmtStartOffset;
  while (firstTokenOffset < prefix.length && /\s/.test(prefix[firstTokenOffset])) {
    firstTokenOffset += 1;
  }
  let declStartLine0 = windowStart0;
  for (let i = 0; i < firstTokenOffset; i++) {
    if (prefix[i] === "\n") {
      declStartLine0 += 1;
    }
  }
  if (firstTokenOffset >= prefix.length) {
    declStartLine0 = defLine0;
  }

  const combinedStmt = `${prefix.slice(firstTokenOffset)}${fullHeadLine.slice(rangeStartChar)}`
    .split("\n")
    .map((l) => stripCSharpLineComment(l).trim())
    .filter((l) => l.length > 0)
    .join(" ");
  const normalizedFull = normalizeCSharpDeclaratorHeader(combinedStmt);

  if (lastTopLevelComma > lastStatementBoundary) {
    const head = fullHeadLine.slice(rangeStartChar, rangeEndChar).trim();
    return {
      declStartLine0,
      isInlineChild: true,
      headLine: head,
      visibilityLine: normalizedFull,
      fullHeader: head,
    };
  }

  return {
    declStartLine0,
    isInlineChild: false,
    headLine: normalizedFull,
    visibilityLine: normalizedFull,
    fullHeader: normalizedFull,
  };
}

/** True ONLY for C# `using` directives (`[global] using [static] <NsOrType>;`
 *  or `[global] using [unsafe] <SingleIdent> = <TypeOrNs>;`), never C# 8+
 *  local `using` declarations (`using MyRes r = ...;`, `using var x = ...;`),
 *  `await using`, or `using (...)` blocks. */
export function isCSharpUsingDirectiveLine(line: string | undefined): boolean {
  const trimmed = (line ?? "").trim();
  if (!/^(?:global\s+)?using\s+/.test(trimmed)) {
    return false;
  }
  const code = stripCSharpLineComment(trimmed)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim();
  const rest = code.replace(/^(?:global\s+)?using\s+/, "");
  if (rest.length === 0 || rest.startsWith("(")) {
    return false;
  }
  const eqIdx = rest.indexOf("=");
  if (eqIdx >= 0) {
    const lhs = rest.slice(0, eqIdx).trim();
    const rhs = rest.slice(eqIdx + 1).trim();
    if (rhs.length === 0 || !rhs.endsWith(";")) {
      return false;
    }
    const aliasName = lhs.replace(/^unsafe\s+/, "").trim();
    return /^@?[A-Za-z_][A-Za-z0-9_]*$/.test(aliasName) && aliasName !== "var";
  }
  const target = rest.replace(/^static\s+/, "").trim();
  if (!target.endsWith(";")) {
    return false;
  }
  const name = target.slice(0, -1).trim();
  if (name.length === 0) {
    return false;
  }
  const withoutGenerics = stripCSharpGenerics(name);
  return /^(?:global\s*::\s*)?@?[A-Za-z_][A-Za-z0-9_]*(?:\s*\.\s*@?[A-Za-z_][A-Za-z0-9_]*)*$/.test(withoutGenerics);
}

/** Count generic type parameters in a normalized `<T, U>` list (0 when absent). */
export function csharpTypeParamArity(typeParams: string | undefined): number {
  if (typeParams === undefined) {
    return 0;
  }
  const trimmed = typeParams.trim();
  if (!trimmed.startsWith("<") || !trimmed.endsWith(">")) {
    return 0;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) {
    return 0;
  }
  let arity = 1;
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (const ch of inner) {
    if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0) angle -= 1;
    else if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "," && angle === 0 && paren === 0 && bracket === 0) {
      arity += 1;
    }
  }
  return arity;
}

/** Normalize whitespace inside a C# parameter list `(...)` so `Process( int )`
 *  and `Process(int)` or `Parse( System . ReadOnlySpan < byte > )` compare equal. */
export function normalizeCSharpParamList(rawParams: string): string {
  return rawParams
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/<\s+/g, "<")
    .replace(/\s+>/g, ">")
    .replace(/\[\s+/g, "[")
    .replace(/\s+\]/g, "]")
    .replace(/\s*,/g, ",")
    .replace(/,(?!\s|$)/g, ", ")
    .replace(/\s*\.\s*/g, ".")
    .replace(/\s+\?/g, "?")
    .trim();
}

/** Strip balanced `<...>` generic type-argument lists from a C# type or symbol
 *  name while preserving `operator <`, `operator <=`, `operator <<`, etc. */
export function stripCSharpGenerics(raw: string): string {
  let out = "";
  let angle = 0;
  for (let i = 0; i < raw.length; i++) {
    if (angle === 0) {
      const opEnd = matchCSharpOperatorTokenEnd(raw, i);
      if (opEnd > i) {
        out += raw.slice(i, opEnd);
        i = opEnd - 1;
        continue;
      }
    }
    const ch = raw[i];
    if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && angle > 0) {
      angle -= 1;
    } else if (angle === 0) {
      out += ch;
    }
  }
  return out.trim();
}

function extractTrailingCSharpTypeParams(head: string): string | undefined {
  const trimmed = head.trim();
  if (!trimmed.endsWith(">")) {
    return undefined;
  }
  let angle = 0;
  let lastOpen = -1;
  let lastClose = -1;
  for (let i = 0; i < trimmed.length; i++) {
    if (angle === 0) {
      const opEnd = matchCSharpOperatorTokenEnd(trimmed, i);
      if (opEnd > i) {
        i = opEnd - 1;
        continue;
      }
    }
    const ch = trimmed[i];
    if (ch === "<") {
      if (angle === 0) {
        lastOpen = i;
      }
      angle += 1;
    } else if (ch === ">" && angle > 0) {
      angle -= 1;
      if (angle === 0) {
        lastClose = i;
      }
    }
  }
  if (lastOpen < 0 || lastClose !== trimmed.length - 1) {
    return undefined;
  }
  return normalizeCSharpParamList(trimmed.slice(lastOpen, lastClose + 1));
}

/** Parse a Roslyn `DocumentSymbol` name (e.g. `Box<T>`, `Map<U>(Func<T, U>, T) : U`,
 *  `Count : int`, `Process(int) : int`, `operator <(Tricky, Tricky) : bool`) into
 *  bare lookup name, optional generic type params, optional normalized parameter
 *  list, overload-disambiguated name, and display label. */
export function parseCSharpDocSymbolName(rawName: string, detail?: string): ParsedCSharpSymbolName {
  const trimmed = rawName.trim();
  // Strip trailing depth-0 `: ReturnType` / `: FieldType` (skipping `::` and operator tokens).
  let paren = 0;
  let angle = 0;
  let bracket = 0;
  let colonIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    if (paren === 0 && angle === 0 && bracket === 0) {
      const opEnd = matchCSharpOperatorTokenEnd(trimmed, i);
      if (opEnd > i) {
        i = opEnd - 1;
        continue;
      }
    }
    const ch = trimmed[i];
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0) angle -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (
      ch === ":" &&
      paren === 0 &&
      angle === 0 &&
      bracket === 0 &&
      trimmed[i + 1] !== ":" &&
      trimmed[i - 1] !== ":"
    ) {
      colonIdx = i;
      break;
    }
  }
  const withoutType = (colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed).trim();

  // Locate top-level `(...)` parameter list outside `<...>`, `[...]`, and operator tokens.
  let openParen = -1;
  let closeParen = -1;
  angle = 0;
  bracket = 0;
  for (let i = 0; i < withoutType.length; i++) {
    if (openParen < 0) {
      if (angle === 0 && bracket === 0) {
        const opEnd = matchCSharpOperatorTokenEnd(withoutType, i);
        if (opEnd > i) {
          i = opEnd - 1;
          continue;
        }
      }
      const ch = withoutType[i];
      if (ch === "<") angle += 1;
      else if (ch === ">" && angle > 0) angle -= 1;
      else if (ch === "[") bracket += 1;
      else if (ch === "]" && bracket > 0) bracket -= 1;
      else if (ch === "(" && angle === 0 && bracket === 0) {
        openParen = i;
        paren = 1;
      }
    } else {
      const ch = withoutType[i];
      if (ch === "(") paren += 1;
      else if (ch === ")") {
        paren -= 1;
        if (paren === 0) {
          closeParen = i;
          break;
        }
      }
    }
  }

  let head = withoutType;
  let paramList: string | undefined;
  if (openParen >= 0) {
    head = withoutType.slice(0, openParen).trim();
    const rawParams = closeParen >= 0 ? withoutType.slice(openParen, closeParen + 1) : withoutType.slice(openParen);
    paramList = normalizeCSharpParamList(rawParams);
  } else if (typeof detail === "string") {
    const dTrim = detail.trim();
    if (dTrim.startsWith("(")) {
      let dParen = 0;
      let dClose = -1;
      for (let i = 0; i < dTrim.length; i++) {
        if (dTrim[i] === "(") dParen += 1;
        else if (dTrim[i] === ")") {
          dParen -= 1;
          if (dParen === 0) {
            dClose = i;
            break;
          }
        }
      }
      if (dClose > 0) {
        paramList = normalizeCSharpParamList(dTrim.slice(0, dClose + 1));
      }
    }
  }

  const typeParams = extractTrailingCSharpTypeParams(head);
  const bareName = stripCSharpGenerics(head).trim();
  const overloadName = paramList !== undefined ? `${bareName}${paramList}` : bareName;
  const signatureLabel =
    trimmed.includes("(") || typeof detail !== "string" || detail.trim().length === 0 || detail.trim() === trimmed
      ? trimmed
      : detail.trim().startsWith("(")
        ? `${trimmed}${detail.trim()}`
        : trimmed;
  return {
    bareName,
    ...(typeParams !== undefined ? { typeParams } : {}),
    ...(paramList !== undefined ? { paramList } : {}),
    overloadName,
    signatureLabel,
  };
}

/** Split a C# type query (`KvCore`, `Box<T>`, `CoreCompletion.Written`,
 *  `Result<T, E>.Ok`, `Dst.Core.SharedWidget`) into optional dot-joined
 *  qualifier and bare generic-stripped leaf type name. */
export function parseCSharpTypeName(raw: string): { qualifier?: string; leafName: string } {
  const trimmed = raw.trim();
  const parts: string[] = [];
  let angle = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0) angle -= 1;
    else if (ch === "." && angle === 0) {
      const seg = stripCSharpGenerics(trimmed.slice(start, i)).trim();
      if (seg.length > 0) {
        parts.push(seg);
      }
      start = i + 1;
    }
  }
  const tail = stripCSharpGenerics(trimmed.slice(start)).trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  if (parts.length === 0) {
    return { leafName: stripCSharpGenerics(trimmed) };
  }
  if (parts.length === 1) {
    return { leafName: parts[0] };
  }
  return {
    qualifier: parts.slice(0, -1).join("."),
    leafName: parts[parts.length - 1],
  };
}

/** Parse Roslyn `workspace/symbol` `containerName` display text:
 *  - `"in Dst.Core (project Demo (net10.0))"` -> `"Dst.Core"`
 *  - `"in Result<T, E> (project Atlas (net10.0))"` -> `"Result"`
 *  - `"in CoreCompletion (project Demo (net8.0))"` -> `"CoreCompletion"`
 *  - `"project Contoso.LocalDb (net9.0)"` -> `""`
 *  - `"in ThirdParty"` -> `"ThirdParty"` */
export function parseRoslynContainerName(raw: string | undefined): string {
  if (typeof raw !== "string") {
    return "";
  }
  let s = raw.trim();
  if (s.length === 0 || /^project\s+/i.test(s)) {
    return "";
  }
  // Strip trailing balanced `(project ...)` clause (supporting nested TFM parens
  // such as `(project Atlas (net10.0))`).
  while (s.endsWith(")")) {
    let depth = 0;
    let openIdx = -1;
    for (let i = s.length - 1; i >= 0; i--) {
      if (s[i] === ")") {
        depth += 1;
      } else if (s[i] === "(") {
        depth -= 1;
        if (depth === 0) {
          openIdx = i;
          break;
        }
      }
    }
    if (openIdx < 0) {
      break;
    }
    const inner = s.slice(openIdx + 1, s.length - 1).trim();
    if (!/^project\s+/i.test(inner)) {
      break;
    }
    s = s.slice(0, openIdx).trimEnd();
  }
  s = s.replace(/^in\s+/i, "").trim();
  if (/^project\s+/i.test(s) || /\.cs\s+-\s+\S/i.test(s)) {
    return "";
  }
  return stripCSharpGenerics(s).trim();
}

function isCSharpCheckedOperatorInSource(
  lines: readonly string[],
  range: { start: { line: number; character: number }; end: { line: number; character: number } },
  selectionRange: { start: { line: number; character: number }; end: { line: number; character: number } } | undefined,
): boolean {
  const maxIdx = lines.length - 1;
  const startLine = Math.min(maxIdx, Math.max(0, range.start.line));
  let slice = "";
  if (selectionRange !== undefined) {
    const selLine = Math.min(maxIdx, Math.max(0, selectionRange.start.line));
    if (selLine > startLine || (selLine === startLine && selectionRange.start.character > range.start.character)) {
      const endLine = Math.min(selLine, startLine + 16);
      if (startLine === endLine) {
        slice = (lines[startLine] ?? "").slice(range.start.character, selectionRange.start.character);
      } else {
        const parts: string[] = [(lines[startLine] ?? "").slice(range.start.character)];
        for (let l = startLine + 1; l < endLine; l++) {
          parts.push(lines[l] ?? "");
        }
        parts.push((lines[endLine] ?? "").slice(0, selectionRange.start.character));
        slice = parts.join("\n");
      }
    }
  }
  if (slice.trim().length === 0) {
    const fallbackLine =
      selectionRange !== undefined ? Math.min(maxIdx, Math.max(0, selectionRange.start.line)) : startLine;
    slice = lines[fallbackLine] ?? "";
  }
  const code = scrubCSharpToCodeLines(slice).join(" ");
  return /\boperator\s+checked\b/.test(code);
}

/** Parse a Roslyn `DocumentSymbol` name and recover C# 11 `operator checked <op>`
 *  from declaration source lines because Roslyn emits identical `DocumentSymbol`
 *  names for checked and unchecked operator pairs. */
export function parseCSharpDocSymbolWithSource(
  rawName: string,
  detail: string | undefined,
  lspKind: number,
  kindScheme: KindScheme,
  range: { start: { line: number; character: number }; end: { line: number; character: number } },
  selectionRange: { start: { line: number; character: number }; end: { line: number; character: number } } | undefined,
  lines: readonly string[] | undefined,
): ParsedCSharpSymbolName {
  const parsed = parseCSharpDocSymbolName(rawName, detail);
  if (
    lines === undefined ||
    lines.length === 0 ||
    !isCSharpOperatorKind(lspKind, kindScheme) ||
    /\boperator\s+checked\b/.test(parsed.bareName) ||
    !/\boperator\b/.test(parsed.bareName)
  ) {
    return parsed;
  }
  if (!isCSharpCheckedOperatorInSource(lines, range, selectionRange)) {
    return parsed;
  }
  const rewrite = (s: string): string => s.replace(/\boperator\b\s*/, "operator checked ");
  return {
    ...parsed,
    bareName: rewrite(parsed.bareName),
    overloadName: rewrite(parsed.overloadName),
    signatureLabel: rewrite(parsed.signatureLabel),
  };
}

/** Strip leading same-line C# `[Attribute(...)]` blocks and inline block
 *  comments so visibility and declaration-head checks inspect the modifiers. */
export function stripLeadingCSharpAttributes(line: string): string {
  let i = 0;
  const len = line.length;
  while (i < len) {
    while (i < len && /\s/.test(line[i])) {
      i += 1;
    }
    if (line[i] === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        break;
      }
      i = end + 2;
      continue;
    }
    if (line[i] !== "[") {
      break;
    }
    let depth = 1;
    let j = i + 1;
    while (j < len && depth > 0) {
      const strEnd = skipCSharpStringOrChar(line, j);
      if (strEnd >= 0) {
        j = strEnd;
        continue;
      }
      const ch = line[j];
      if (ch === "/" && line[j + 1] === "*") {
        const end = line.indexOf("*/", j + 2);
        if (end < 0) {
          j = len;
          break;
        }
        j = end + 2;
        continue;
      }
      if (ch === "/" && line[j + 1] === "/") {
        const nl = line.indexOf("\n", j + 2);
        j = nl < 0 ? len : nl + 1;
        continue;
      }
      if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
      }
      j += 1;
    }
    if (depth !== 0) {
      break;
    }
    i = j;
  }
  return line.slice(i).trimStart();
}

/** Line-preserving C# comment & string scrubber so brace/namespace scanning
 *  never misreads comments, verbatim strings, interpolated strings, or raw strings. */
function scrubCSharpToCodeLines(text: string): string[] {
  const clean = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const out: string[] = [];
  let cur = "";
  const n = clean.length;
  let i = 0;

  while (i < n) {
    const c = clean[i];
    const next = clean[i + 1] ?? "";
    if (c === "\n") {
      out.push(cur);
      cur = "";
      i += 1;
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < n && clean[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < n && !(clean[i] === "*" && clean[i + 1] === "/")) {
        if (clean[i] === "\n") {
          out.push(cur);
          cur = "";
        }
        i += 1;
      }
      i += 2;
      cur += " ";
      continue;
    }
    const strEnd = skipCSharpStringOrChar(clean, i);
    if (strEnd >= 0) {
      for (let k = i; k < strEnd; k++) {
        if (clean[k] === "\n") {
          out.push(cur);
          cur = "";
        }
      }
      cur += " ";
      i = strEnd;
      continue;
    }
    cur += c;
    i += 1;
  }
  out.push(cur);
  return out;
}

const CS_TYPE_HEAD_RE =
  /^(?:(?:public|internal|private|protected|static|sealed|abstract|partial|readonly|unsafe|ref|file|new)\s+)*(?:record\s+(?:class|struct)|class|struct|interface|enum|record)\s+([A-Za-z_]\w*)/;

export interface CSharpDiskTypeInfo {
  namespace: string;
  outerTypes: string[];
  isPartial: boolean;
}

/** Brace-aware inspection of a C# type declaration at 0-based `line0`:
 *  recovers its enclosing namespace (handling BOM, file-scoped, single-line,
 *  and nested block namespaces), enclosing outer type chain (including
 *  single-line nested types), and whether the declaration carries `partial`. */
export function inspectCSharpTypeAtLine(
  text: string | undefined,
  line0: number,
  bareName?: string,
): CSharpDiskTypeInfo {
  if (text === undefined || line0 < 0) {
    return { namespace: "", outerTypes: [], isPartial: false };
  }
  const lines = scrubCSharpToCodeLines(text);
  if (line0 >= lines.length) {
    return { namespace: "", outerTypes: [], isPartial: false };
  }

  let fileScopedNs: string | undefined;
  const stack: Array<{ kind: "namespace" | "type"; name: string; atDepth: number }> = [];
  let pendingScope: { kind: "namespace" | "type"; name: string } | undefined;
  let depth = 0;
  let paren = 0;
  let bracket = 0;
  let stmtBuf = "";

  const feedSegment = (seg: string): void => {
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i];
      if (ch === "(") {
        paren += 1;
        stmtBuf += ch;
        continue;
      }
      if (ch === ")" && paren > 0) {
        paren -= 1;
        stmtBuf += ch;
        continue;
      }
      if (ch === "[") {
        bracket += 1;
        stmtBuf += ch;
        continue;
      }
      if (ch === "]" && bracket > 0) {
        bracket -= 1;
        stmtBuf += ch;
        continue;
      }
      if (paren === 0 && bracket === 0 && (ch === "{" || ch === "}" || ch === ";")) {
        const stmt = stripLeadingCSharpAttributes(stmtBuf).trim();
        stmtBuf = "";
        if (stmt.length > 0 && pendingScope === undefined) {
          const nsMatch = /^namespace\s+([A-Za-z_][A-Za-z0-9_.]*)\s*$/.exec(stmt);
          if (nsMatch !== null) {
            if (ch === ";") {
              fileScopedNs = nsMatch[1];
            } else if (ch === "{") {
              pendingScope = { kind: "namespace", name: nsMatch[1] };
            }
          } else {
            const typeMatch = CS_TYPE_HEAD_RE.exec(stmt);
            if (typeMatch !== null) {
              pendingScope = { kind: "type", name: typeMatch[1] };
            }
          }
        }
        if (ch === "{") {
          if (pendingScope !== undefined) {
            stack.push({ kind: pendingScope.kind, name: pendingScope.name, atDepth: depth });
            pendingScope = undefined;
          }
          depth += 1;
        } else if (ch === "}") {
          pendingScope = undefined;
          depth = Math.max(0, depth - 1);
          while (stack.length > 0 && stack[stack.length - 1].atDepth >= depth) {
            stack.pop();
          }
        } else {
          pendingScope = undefined;
        }
        continue;
      }
      stmtBuf += ch;
    }
  };

  for (let l = 0; l < line0; l++) {
    const rawLine = lines[l];
    if (/^\s*#/.test(rawLine)) {
      continue;
    }
    feedSegment(rawLine);
    stmtBuf += " ";
  }

  // Also scan the prefix of `line0` ahead of the target declaration keyword so
  // single-line namespaces (`namespace Ns { public class Foo { } }`) and
  // single-line nested types (`record Op { record Write(...) : Op; }`) populate
  // `namespace`, `outerTypes`, and scoped `isPartial` modifiers accurately.
  const targetLine = lines[line0];
  const kwRe =
    bareName !== undefined && bareName.length > 0
      ? new RegExp(
          `\\b(?:record\\s+(?:class|struct)|class|struct|interface|enum|record)\\s+${escapeRegex(bareName)}\\b`,
        )
      : /\b(?:record\s+(?:class|struct)|class|struct|interface|enum|record)\b/;
  const kwMatch = kwRe.exec(targetLine);
  let targetEndIdx = kwMatch !== null ? kwMatch.index : -1;
  if (targetEndIdx < 0 && bareName !== undefined && bareName.length > 0) {
    const nameMatch = new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(bareName)}(?![A-Za-z0-9_])`).exec(targetLine);
    if (nameMatch !== null) {
      targetEndIdx = nameMatch.index;
    }
  }
  if (targetEndIdx > 0 && !/^\s*#/.test(targetLine)) {
    feedSegment(targetLine.slice(0, targetEndIdx));
  }

  const nsParts: string[] = [];
  if (fileScopedNs !== undefined) {
    nsParts.push(fileScopedNs);
  }
  const outerTypes: string[] = [];
  for (const entry of stack) {
    if (entry.kind === "namespace") {
      nsParts.push(entry.name);
    } else {
      outerTypes.push(entry.name);
    }
  }

  const modifierPrefix = stripLeadingCSharpAttributes(stmtBuf).trim();
  const isEnumDecl = kwMatch !== null && /^enum\b/.test(kwMatch[0]);
  const isPartial = !isEnumDecl && /\bpartial\b/.test(modifierPrefix);

  return {
    namespace: nsParts.join("."),
    outerTypes,
    isPartial,
  };
}

function isNonWorkspaceCSharpUri(uri: string, projectRoot: string | undefined): boolean {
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
  if (projectRoot !== undefined && projectRoot.length > 0) {
    return !isSameOrInsideDir(canonicalFileForUri(uri), canonicalRoot(projectRoot));
  }
  return false;
}

/** CLI-side C# `workspace/symbol` type resolution supporting generic stripping,
 *  multi-TFM deduplication, nested & namespace-qualified lookup, Roslyn
 *  `containerName` parsing, same-namespace `partial` type grouping, `--file`
 *  disambiguation, and container-qualified candidate `label`s on ambiguity. */
export async function resolveCSharpTypeByName(
  ex: WorkspaceSymbolCapable,
  name: string,
  targetFile?: string,
  projectRoot?: string,
  readFile: (p: string) => string | undefined = readTextSafe,
): Promise<TypeResolveResult> {
  const { qualifier, leafName } = parseCSharpTypeName(name);
  if (leafName.length === 0) {
    return { status: "not-found" };
  }

  let raw: unknown;
  try {
    raw = await ex.workspaceSymbols(leafName);
  } catch {
    return { status: "not-found" };
  }
  if ((!Array.isArray(raw) || raw.length === 0) && name.trim() !== leafName) {
    try {
      raw = await ex.workspaceSymbols(name.trim());
    } catch {
      return { status: "not-found" };
    }
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { status: "not-found" };
  }

  interface CSharpTypeHit {
    cursor: SourceCursor;
    filePath: string;
    symLeaf: string;
    parsedContainer: string;
    hasDiskText: boolean;
    diskInfo: CSharpDiskTypeInfo;
    fullPrefix: string;
    label: string;
    inWorkspace: boolean;
    outlineKind?: OutlineSymbolKind;
  }

  const textCache = new Map<string, string | undefined>();
  const getText = (p: string): string | undefined => {
    if (!textCache.has(p)) {
      textCache.set(p, readFile(p));
    }
    return textCache.get(p);
  };

  // Keep only C# type kinds and deduplicate multi-TFM hits by (canonicalFile, line, strippedName).
  const dedup = new Map<string, CSharpTypeHit>();
  for (const item of raw as Array<{
    name?: unknown;
    kind?: unknown;
    containerName?: unknown;
    location?: {
      uri?: unknown;
      range?: { start?: { line?: unknown; character?: unknown } };
    };
  }>) {
    if (typeof item?.name !== "string" || typeof item.kind !== "number" || !CSHARP_TYPE_KINDS.has(item.kind)) {
      continue;
    }
    const symLeaf = parseCSharpTypeName(item.name).leafName;
    if (symLeaf !== leafName) {
      continue;
    }
    const uri = item.location?.uri;
    const line = item.location?.range?.start?.line;
    const character = item.location?.range?.start?.character;
    if (typeof uri !== "string" || typeof line !== "number" || typeof character !== "number") {
      continue;
    }
    const filePath = canonicalFileForUri(uri);
    const dedupKey = `${filePath}\u0000${line}\u0000${symLeaf}`;
    if (dedup.has(dedupKey)) {
      continue;
    }
    const parsedContainer = parseRoslynContainerName(
      typeof item.containerName === "string" ? item.containerName : undefined,
    );
    const inWorkspace = !isNonWorkspaceCSharpUri(uri, projectRoot);
    const diskText = uri.startsWith("file:") ? getText(filePath) : undefined;
    const hasDiskText = diskText !== undefined;
    const diskInfo = hasDiskText
      ? inspectCSharpTypeAtLine(diskText, line, symLeaf)
      : { namespace: "", outerTypes: [], isPartial: false };

    const prefixParts: string[] = [];
    if (diskInfo.namespace.length > 0) {
      prefixParts.push(diskInfo.namespace);
    }
    if (diskInfo.outerTypes.length > 0) {
      prefixParts.push(...diskInfo.outerTypes);
    }
    const fullPrefix = prefixParts.length > 0 ? prefixParts.join(".") : hasDiskText ? "" : parsedContainer;
    const label = fullPrefix.length > 0 ? `${fullPrefix}.${symLeaf}` : symLeaf;

    dedup.set(dedupKey, {
      cursor: { uri, line, character },
      filePath,
      symLeaf,
      parsedContainer,
      hasDiskText,
      diskInfo,
      fullPrefix,
      label,
      inWorkspace,
      outlineKind: lspTypeKindToOutlineKind(item.kind, "csharp"),
    });
  }

  let hits = [...dedup.values()];
  if (hits.length === 0) {
    return { status: "not-found" };
  }

  // Prefer workspace declarations over decompiled metadata-as-source / generated files.
  const wsHits = hits.filter((h) => h.inWorkspace);
  if (wsHits.length > 0) {
    hits = wsHits;
  }

  // Apply qualifier filtering (e.g. `CoreCompletion.Written`, `Result.Ok`, `Dst.Core.KvCore`).
  if (qualifier !== undefined) {
    const exactMatches = hits.filter((h) => {
      const outerChain = h.diskInfo.outerTypes.join(".");
      return (
        h.fullPrefix === qualifier ||
        h.parsedContainer === qualifier ||
        (outerChain.length > 0 && outerChain === qualifier) ||
        (h.diskInfo.outerTypes.length === 0 && h.diskInfo.namespace === qualifier)
      );
    });
    if (exactMatches.length > 0) {
      hits = exactMatches;
    } else {
      hits = hits.filter((h) => {
        const suffix = `.${qualifier}`;
        return (
          h.fullPrefix.endsWith(suffix) ||
          h.parsedContainer.endsWith(suffix) ||
          (h.diskInfo.outerTypes.length === 0 && h.diskInfo.namespace.endsWith(suffix))
        );
      });
    }
    if (hits.length === 0) {
      return { status: "not-found" };
    }
  }

  const canonTarget = targetFile !== undefined && targetFile.length > 0 ? canonicalRoot(targetFile) : undefined;

  // Group same-namespace + same-outer-container partial declarations into ONE logical type.
  // Cross-namespace partials and mixed partial/non-partial collisions stay distinct and refuse.
  const groups = new Map<string, CSharpTypeHit[]>();
  for (const h of hits) {
    // When disk text was readable, trust `diskInfo.namespace === ""` as the
    // true global namespace instead of falling back to Roslyn's `containerName`.
    const effectiveNs = h.hasDiskText ? h.diskInfo.namespace : h.parsedContainer;
    const key = `${effectiveNs}\u0000${h.diskInfo.outerTypes.join(".")}\u0000${h.symLeaf}`;
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.push(h);
    } else {
      groups.set(key, [h]);
    }
  }

  const logical: CSharpTypeHit[] = [];
  for (const group of groups.values()) {
    if (group.length > 1 && group.every((h) => h.diskInfo.isPartial)) {
      const exactFileHit = canonTarget !== undefined ? group.find((h) => h.filePath === canonTarget) : undefined;
      if (exactFileHit !== undefined) {
        logical.push(exactFileHit);
      } else {
        const sorted = [...group].sort(
          (a, b) =>
            a.filePath.localeCompare(b.filePath) ||
            a.cursor.line - b.cursor.line ||
            a.cursor.character - b.cursor.character,
        );
        logical.push(sorted[0]);
      }
    } else {
      logical.push(...group);
    }
  }

  if (logical.length === 0) {
    return { status: "not-found" };
  }
  if (canonTarget !== undefined && isExistingDirectory(canonTarget)) {
    const inDir = logical.filter((h) => isSameOrInsideDir(h.filePath, canonTarget));
    if (inDir.length === 0) {
      return { status: "not-found" };
    }
    if (inDir.length === 1) {
      return { status: "ok", cursor: inDir[0].cursor };
    }
    inDir.sort(
      (a, b) =>
        a.filePath.localeCompare(b.filePath) ||
        a.cursor.line - b.cursor.line ||
        a.cursor.character - b.cursor.character,
    );
    return {
      status: "ambiguous",
      candidates: inDir.map((h) => toCandidate(h.cursor, h.label, h.outlineKind)),
    };
  }
  if (logical.length === 1) {
    return { status: "ok", cursor: logical[0].cursor };
  }

  // Apply `--file` disambiguation before refusing `ambiguous-symbol`.
  if (canonTarget !== undefined) {
    const inExactFile = logical.filter((h) => h.filePath === canonTarget);
    if (inExactFile.length === 1) {
      return { status: "ok", cursor: inExactFile[0].cursor };
    }
    const targetDir = path.dirname(canonTarget);
    const inSameDir = logical.filter((h) => path.dirname(h.filePath) === targetDir);
    if (inSameDir.length === 1) {
      return { status: "ok", cursor: inSameDir[0].cursor };
    }
  }

  logical.sort(
    (a, b) =>
      a.filePath.localeCompare(b.filePath) ||
      a.cursor.line - b.cursor.line ||
      a.cursor.character - b.cursor.character,
  );
  return {
    status: "ambiguous",
    candidates: logical.map((h) => toCandidate(h.cursor, h.label, h.outlineKind)),
  };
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

export interface EnclosingRustTraitImpl {
  traitPath: string;
  traitTail: string;
  targetType: string;
  traitInSameFile: boolean;
  /** Module-qualified same-file trait path (e.g. `a::Worker`) whenever the
   *  matched same-file trait lives in a nested module (`moduleContainers.length > 0`).
   *  Omitted for top-level traits so `<relPath>::<traitTail>::<leafName>` is used. */
  traitQueryPath?: string;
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
  /** Present when this Rust callable is declared directly inside `impl Trait for Type`. */
  enclosingRustTraitImpl?: EnclosingRustTraitImpl;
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

const RECOGNIZED_FILE_EXTENSIONS = new Set([
  ".rs",
  ".go",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyi",
  ".cs",
  ".csx",
  ".vb",
  ".fs",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hh",
  ".hpp",
  ".java",
  ".kt",
  ".swift",
  ".rb",
  ".php",
  ".json",
  ".toml",
  ".yaml",
  ".yml",
  ".xml",
  ".md",
  ".txt",
  ".csproj",
  ".sln",
  ".slnx",
]);

function hasRecognizedFileExtension(candidate: string): boolean {
  const dot = candidate.lastIndexOf(".");
  if (dot <= 0) {
    return false;
  }
  return RECOGNIZED_FILE_EXTENSIONS.has(candidate.slice(dot).toLowerCase());
}

function looksLikeFilePathToken(raw: string): boolean {
  if (raw.includes("/") || raw.includes("\\")) {
    return true;
  }
  if (raw.startsWith(".")) {
    return true;
  }
  return hasRecognizedFileExtension(raw);
}

function hasStraySingleColon(raw: string): boolean {
  let paren = 0;
  let angle = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0 && raw[i - 1] !== "-" && raw[i - 1] !== "=") angle -= 1;
    else if (ch === ":" && paren === 0 && angle === 0) {
      if (raw[i + 1] === ":") {
        i += 1;
      } else {
        return true;
      }
    }
  }
  return false;
}

function hasOuterWhitespace(raw: string): boolean {
  let paren = 0;
  let angle = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0 && raw[i - 1] !== "-" && raw[i - 1] !== "=") angle -= 1;
    else if (/\s/.test(ch) && paren === 0 && angle === 0) {
      return true;
    }
  }
  return false;
}

export type TargetInputClassification =
  | { kind: "file"; parsed: ParsedCallableTarget }
  | { kind: "bare-symbol"; symbolSpec: string }
  | { kind: "invalid" };

export interface ParsedRustImplSpec {
  /** Normalized canonical display string (whitespace-normalized). */
  raw: string;
  /** Explicit leading module container chain (e.g. `["inner"]` for `inner::impl Tape`). */
  moduleContainers: string[];
  /** True when the spec included an explicit `impl` keyword. */
  hasImplKeyword: boolean;
  /** True iff `Trait for Target` at angle/paren/bracket depth 0. */
  isTraitImpl: boolean;
  /** Trait expression preserving generic args, when `isTraitImpl`. */
  traitWithGenerics?: string;
  /** Trait path with balanced `<...>` stripped, when `isTraitImpl`. */
  traitPath?: string;
  /** Tail `::` segment of `traitPath`, when `isTraitImpl`. */
  traitTail?: string;
  /** Target type expression preserving generic args. */
  targetWithGenerics: string;
  /** Target type path with balanced `<...>` stripped. */
  targetPath: string;
  /** Tail `::` segment of `targetPath`. */
  targetTail: string;
  /** True if the query included `<...>` on trait or target type. */
  hasExplicitGenerics: boolean;
}

const RUST_NON_TYPE_KEYWORDS = new Set([
  "let",
  "fn",
  "struct",
  "enum",
  "pub",
  "use",
  "mod",
  "return",
  "if",
  "else",
  "while",
  "loop",
  "match",
  "type",
  "static",
  "trait",
  "where",
  "impl",
  "for",
  "in",
  "as",
]);

const RUST_NO_GENERIC_COLLAPSE_KEYWORDS = new Set([
  ...Array.from(RUST_NON_TYPE_KEYWORDS).filter((kw) => kw !== "impl"),
  "mut",
  "const",
  "dyn",
  "unsafe",
  "default",
  "extern",
  "async",
  "move",
  "ref",
]);

function skipRustRawString(text: string, start: number): number {
  let j = start;
  if (text[j] === "b") {
    j += 1;
  }
  if (text[j] !== "r") {
    return start;
  }
  j += 1;
  let hashes = 0;
  while (j < text.length && text[j] === "#") {
    hashes += 1;
    j += 1;
  }
  if (text[j] !== '"') {
    return start;
  }
  j += 1;
  while (j < text.length) {
    if (text[j] === '"') {
      let k = j + 1;
      let matched = 0;
      while (matched < hashes && k < text.length && text[k] === "#") {
        matched += 1;
        k += 1;
      }
      if (matched === hashes) {
        return k;
      }
    }
    j += 1;
  }
  return text.length;
}

function skipRustBlockComment(text: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < text.length && depth > 0) {
    if (text[i] === "/" && text[i + 1] === "*") {
      depth += 1;
      i += 2;
    } else if (text[i] === "*" && text[i + 1] === "/") {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return i;
}

function skipRustCharLiteral(text: string, start: number): number {
  if (text[start] !== "'") {
    return start;
  }
  const next = text[start + 1];
  if (next === undefined || next === "'") {
    return start;
  }
  if (next === "\\") {
    let i = start + 2;
    while (i < text.length && i < start + 14) {
      if (text[i] === "'") {
        return i + 1;
      }
      if (text[i] === "\n") {
        return start;
      }
      i += 1;
    }
    return start;
  }
  if (text[start + 2] === "'") {
    return start + 3;
  }
  return start;
}

function stripRustCommentsForImpl(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      out += " ";
      i = nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      out += " ";
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === '"' || (ch === "b" && text[i + 1] === '"')) {
      const start = i;
      i += ch === "b" ? 2 : 1;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
        } else if (text[i] === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      out += text.slice(start, i);
      continue;
    }
    if (ch === "r" || (ch === "b" && text[i + 1] === "r")) {
      const end = skipRustRawString(text, i);
      if (end > i) {
        out += text.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === "'") {
      const end = skipRustCharLiteral(text, i);
      if (end > i) {
        out += text.slice(i, end);
        i = end;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function findBalancedRustAngleEnd(text: string, openIdx: number): number {
  if (text[openIdx] !== "<") {
    return -1;
  }
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") {
      paren += 1;
    } else if (ch === ")" && paren > 0) {
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && text[i - 1] !== "-" && text[i - 1] !== "=") {
      angle -= 1;
      if (angle === 0 && paren === 0 && bracket === 0) {
        return i + 1;
      }
      if (angle < 0) {
        return -1;
      }
    }
  }
  return -1;
}

function stripTrailingRustWhereAndBrace(text: string): string {
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") {
      paren += 1;
    } else if (ch === ")" && paren > 0) {
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && angle > 0 && text[i - 1] !== "-" && text[i - 1] !== "=") {
      angle -= 1;
    } else if (paren === 0 && bracket === 0 && angle === 0) {
      if (ch === "{" || ch === ";") {
        return text.slice(0, i).trim();
      }
      if (
        text.startsWith("where", i) &&
        (i === 0 || !/[A-Za-z0-9_#]/.test(text[i - 1])) &&
        (i + 5 >= text.length || !/[A-Za-z0-9_]/.test(text[i + 5]))
      ) {
        return text.slice(0, i).trim();
      }
    }
  }
  return text.trim();
}

function findTopLevelRustFor(text: string): number {
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") {
      paren += 1;
    } else if (ch === ")" && paren > 0) {
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && angle > 0 && text[i - 1] !== "-" && text[i - 1] !== "=") {
      angle -= 1;
    } else if (
      paren === 0 &&
      bracket === 0 &&
      angle === 0 &&
      text.startsWith("for", i) &&
      i > 0 &&
      /[\s>\])]/.test(text[i - 1]) &&
      !(i >= 2 && text[i - 1] === ":" && text[i - 2] === ":") &&
      i + 3 < text.length &&
      /\s/.test(text[i + 3])
    ) {
      return i;
    }
  }
  return -1;
}

function containsTopLevelRustAs(inner: string): boolean {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "(") {
      paren += 1;
    } else if (ch === ")" && paren > 0) {
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && inner[i - 1] !== "-" && inner[i - 1] !== "=") {
      if (angle > 0) {
        angle -= 1;
      }
    } else if (
      angle === 0 &&
      paren === 0 &&
      bracket === 0 &&
      ch === "a" &&
      inner[i + 1] === "s" &&
      (i === 0 || !/[A-Za-z0-9_#]/.test(inner[i - 1])) &&
      (i + 2 >= inner.length || !/[A-Za-z0-9_]/.test(inner[i + 2]))
    ) {
      return true;
    }
  }
  return false;
}

/** True when `before` ends with the closing `>` of `impl<...>` or higher-ranked
 *  `for<...>` (excluding qualified associated paths like `<T as Trait>`). */
function endsWithRustGenericKeywordClose(before: string): boolean {
  if (!before.endsWith(">")) {
    return false;
  }
  const prev = before[before.length - 2];
  if (prev === "-" || prev === "=") {
    return false;
  }
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let openIdx = -1;
  for (let i = before.length - 1; i >= 0; i--) {
    const ch = before[i];
    if (ch === ")") {
      paren += 1;
    } else if (ch === "(" && paren > 0) {
      paren -= 1;
    } else if (ch === "]") {
      bracket += 1;
    } else if (ch === "[" && bracket > 0) {
      bracket -= 1;
    } else if (ch === ">" && before[i - 1] !== "-" && before[i - 1] !== "=") {
      angle += 1;
    } else if (ch === "<") {
      angle -= 1;
      if (angle === 0 && paren === 0 && bracket === 0) {
        openIdx = i;
        break;
      }
      if (angle < 0) {
        return false;
      }
    }
  }
  if (openIdx <= 0) {
    return false;
  }
  const inner = before.slice(openIdx + 1, before.length - 1);
  if (containsTopLevelRustAs(inner)) {
    return false;
  }
  const rawPrefix = before.slice(0, openIdx);
  const prefix = rawPrefix.trimEnd();
  if (/(?:^|[^#'A-Za-z0-9_])impl$/.test(prefix)) {
    return true;
  }
  if (/(?:^|[^#'A-Za-z0-9_])for$/.test(prefix)) {
    return rawPrefix.length === prefix.length || inner.trimStart().startsWith("'");
  }
  return false;
}

export function normalizeRustTypeExpr(raw: string): string {
  return raw
    .replace(/\s*::\s*/g, (match, offset: number, str: string) => {
      if (offset === 0 || !/^\s/.test(match)) {
        return "::";
      }
      const before = str.slice(0, offset);
      // Preserve the separating space before a global-path leading `::` after
      // Rust keywords, lifetimes, return arrows, single colons (`x: ::core`),
      // `=` (`Item = ::ext::Val`), or `impl<...>` / `for<...>`. Exclude `#` so
      // raw-identifier keyword paths (`r#for :: Ping`) collapse normally.
      if (
        /(?:^|[^#A-Za-z0-9_])(?:impl|for|unsafe|default|dyn|mut|const|as|where)$/.test(before) ||
        /(?:^|[^A-Za-z0-9_])'[A-Za-z_][A-Za-z0-9_]*$/.test(before) ||
        /->$/.test(before) ||
        /(?:^|[^:]):$/.test(before) ||
        /=$/.test(before) ||
        endsWithRustGenericKeywordClose(before)
      ) {
        return " ::";
      }
      return "::";
    })
    .replace(/<\s+/g, "<")
    .replace(/\s+>/g, ">")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/\[\s+/g, "[")
    .replace(/\s+\]/g, "]")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\s*\+\s*/g, " + ")
    .replace(/\s+/g, " ")
    .replace(/&\s+('[A-Za-z_][A-Za-z0-9_]*)(?!')/g, "&$1")
    .replace(/(^|[^#'A-Za-z0-9_])for\s+(?=<')/g, "$1for")
    .replace(/(^|[^'A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\s+(?=<)/g, (m, prefix: string, ident: string) =>
      prefix !== "#" && RUST_NO_GENERIC_COLLAPSE_KEYWORDS.has(ident) ? m : `${prefix}${ident}`,
    )
    .trim();
}

function stripRustGenericsFromExpr(expr: string): string {
  let out = "";
  let i = 0;
  while (i < expr.length) {
    if (expr[i] === "<") {
      const end = findBalancedRustAngleEnd(expr, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    out += expr[i];
    i += 1;
  }
  // Drop reference lifetime prefixes and normalize reference/pointer/polarity
  // spacing: `&'a mut T` / `& mut T` -> `&mut T`, `&'a T` / `& T` -> `&T`.
  const normalized = out
    .replace(/&\s*'[A-Za-z_][A-Za-z0-9_]*(?:\s+|(?=[[(]))/g, "&")
    .replace(/&\s+/g, "&")
    .replace(/\*\s+(const|mut)\b/g, "*$1")
    .replace(/^!\s+/, "!");
  return normalizeRustTypeExpr(normalized);
}

function splitDepthZeroRustSegments(expr: string): string[] {
  const parts: string[] = [];
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0 && expr[i - 1] !== "-" && expr[i - 1] !== "=") angle -= 1;
    else if (paren === 0 && bracket === 0 && angle === 0 && ch === ":" && expr[i + 1] === ":") {
      parts.push(expr.slice(start, i).trim());
      start = i + 2;
      i += 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts.filter((p) => p.length > 0);
}

function stripRustLeadingTypeModifiers(expr: string): string {
  let rest = expr.trim();
  while (rest.length > 0) {
    if (rest.startsWith("!")) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    const refMut = /^&\s*mut\b\s*/.exec(rest);
    if (refMut !== null) {
      rest = rest.slice(refMut[0].length);
      continue;
    }
    const refShared = /^&\s*/.exec(rest);
    if (refShared !== null) {
      rest = rest.slice(refShared[0].length);
      continue;
    }
    const rawPtr = /^\*\s*(?:const|mut)\b\s*/.exec(rest);
    if (rawPtr !== null) {
      rest = rest.slice(rawPtr[0].length);
      continue;
    }
    const modKw = /^(?:const|unsafe|dyn)\b\s+/.exec(rest);
    if (modKw !== null) {
      rest = rest.slice(modKw[0].length);
      continue;
    }
    break;
  }
  return rest;
}

function rustTypePathTail(erasedPath: string): string {
  let rest = erasedPath.trim();
  let prefix = "";
  while (rest.length > 0) {
    if (rest.startsWith("!")) {
      prefix += "!";
      rest = rest.slice(1).trimStart();
      continue;
    }
    const refMut = /^&\s*mut\b\s*/.exec(rest);
    if (refMut !== null) {
      prefix += "&mut ";
      rest = rest.slice(refMut[0].length);
      continue;
    }
    const refShared = /^&\s*/.exec(rest);
    if (refShared !== null) {
      prefix += "&";
      rest = rest.slice(refShared[0].length);
      continue;
    }
    const rawPtr = /^\*\s*(const|mut)\b\s*/.exec(rest);
    if (rawPtr !== null) {
      prefix += `*${rawPtr[1]} `;
      rest = rest.slice(rawPtr[0].length);
      continue;
    }
    const modKw = /^(?:const|unsafe|dyn)\b\s+/.exec(rest);
    if (modKw !== null) {
      rest = rest.slice(modKw[0].length);
      continue;
    }
    break;
  }
  const segs = splitDepthZeroRustSegments(rest);
  const tail = segs.length > 0 ? segs[segs.length - 1] : rest;
  return `${prefix}${tail}`;
}

/** Extract the bare Rust identifier from a type/trait path or tail by stripping
 *  leading polarity, reference, pointer, and keyword modifiers (`!`, `&`,
 *  `&mut`, `*const`, `*mut`, `dyn`, `const`, `unsafe`), taking the final `::`
 *  segment, and removing any `r#` raw-ident prefix. */
export function extractRustBaseIdent(tailOrPath: string): string {
  const withoutModifiers = stripRustLeadingTypeModifiers(stripRustGenericsFromExpr(tailOrPath));
  const segs = splitDepthZeroRustSegments(withoutModifiers);
  const last = (segs.length > 0 ? segs[segs.length - 1] : withoutModifiers).trim();
  return stripRawIdentPrefix(last, "rust");
}

function isValidRustTypeOrTraitExpr(expr: string): boolean {
  const trimmed = expr.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.endsWith("::") ||
    trimmed.includes(":::")
  ) {
    return false;
  }
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  const tokens: string[] = [];
  let tokStart = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (paren === 0 && bracket === 0 && angle === 0 && /\s/.test(ch)) {
      if (tokStart >= 0) {
        tokens.push(trimmed.slice(tokStart, i));
        tokStart = -1;
      }
      continue;
    }
    if (tokStart < 0) {
      tokStart = i;
    }
    if (ch === "(") {
      paren += 1;
    } else if (ch === ")") {
      if (paren === 0) return false;
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]") {
      if (bracket === 0) return false;
      bracket -= 1;
    } else if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && trimmed[i - 1] !== "-" && trimmed[i - 1] !== "=") {
      if (angle === 0) return false;
      angle -= 1;
    } else if (ch === ":" && paren === 0 && bracket === 0 && angle === 0) {
      if (trimmed[i + 1] === ":") {
        i += 1;
      } else {
        return false;
      }
    }
  }
  if (paren !== 0 || bracket !== 0 || angle !== 0) {
    return false;
  }
  if (tokStart >= 0) {
    tokens.push(trimmed.slice(tokStart));
  }
  if (tokens.length === 0) {
    return false;
  }
  const firstBase = tokens[0].replace(/^!/, "");
  if (RUST_NON_TYPE_KEYWORDS.has(firstBase)) {
    return false;
  }
  const isModifierToken = (tok: string): boolean =>
    tok === "&" ||
    tok === "&mut" ||
    tok === "*" ||
    tok === "*const" ||
    tok === "*mut" ||
    tok === "mut" ||
    tok === "const" ||
    tok === "dyn" ||
    tok === "unsafe" ||
    tok === "!" ||
    tok === "+" ||
    tok === "->" ||
    /^&'[A-Za-z_][A-Za-z0-9_]*$/.test(tok) ||
    /^for<.+>$/.test(tok);
  for (let i = 0; i < tokens.length - 1; i++) {
    const cur = tokens[i];
    const nxt = tokens[i + 1];
    const curOk = isModifierToken(cur) || /[+&*!,]$/.test(cur) || cur.endsWith("::");
    const nxtOk = nxt === "+" || nxt === "->" || /^[+,]/.test(nxt) || nxt.startsWith("::");
    if (!curOk && !nxtOk) {
      return false;
    }
  }
  const last = tokens[tokens.length - 1];
  if (isModifierToken(last)) {
    return false;
  }
  return /[A-Za-z0-9_\])]/.test(last);
}

/** Parse a Rust `impl` block query or disk header into canonical normalized fields.
 *  Recognizes both explicit `impl` forms (with optional `<mod>::...::` prefix,
 *  `unsafe`, impl-level `<...>` generics/bounds, and `where` clause) AND trait
 *  shorthand without leading `impl` (`Drop for Run`, `AsyncWrite for TcpStream<B>`,
 *  `fmt::Display for Item`, `inner::Drop for Run`). Returns `undefined` for
 *  non-`impl` targets or malformed expressions. */
export function parseRustImplSpec(rawSpec: string): ParsedRustImplSpec | undefined {
  const cleaned = stripRustCommentsForImpl(rawSpec).trim();
  if (cleaned.length === 0 || cleaned.includes("/") || cleaned.includes("\\")) {
    return undefined;
  }

  const implMatch = /^((?:[A-Za-z_][A-Za-z0-9_]*::)+)?(?:(?:default|unsafe)\s+)*impl(?=\s|<|$)([\s\S]*)$/.exec(
    cleaned,
  );
  if (implMatch !== null) {
    const modPrefix = implMatch[1] ?? "";
    const moduleContainers = modPrefix.length > 0 ? modPrefix.slice(0, -2).split("::") : [];
    let rest = (implMatch[2] ?? "").trim();
    if (rest.startsWith("<")) {
      const end = findBalancedRustAngleEnd(rest, 0);
      if (end < 0) {
        return undefined;
      }
      rest = rest.slice(end).trim();
    }
    rest = stripTrailingRustWhereAndBrace(rest);
    if (rest.length === 0) {
      return undefined;
    }
    const forIdx = findTopLevelRustFor(rest);
    if (forIdx >= 0) {
      const rawTrait = rest.slice(0, forIdx).trim();
      const rawTarget = rest.slice(forIdx + 3).trim();
      const traitWithGenerics = normalizeRustTypeExpr(rawTrait);
      const targetWithGenerics = normalizeRustTypeExpr(rawTarget);
      if (!isValidRustTypeOrTraitExpr(traitWithGenerics) || !isValidRustTypeOrTraitExpr(targetWithGenerics)) {
        return undefined;
      }
      const traitPath = stripRustGenericsFromExpr(traitWithGenerics);
      const targetPath = stripRustGenericsFromExpr(targetWithGenerics);
      return {
        raw: normalizeRustTypeExpr(stripTrailingRustWhereAndBrace(cleaned)),
        moduleContainers,
        hasImplKeyword: true,
        isTraitImpl: true,
        traitWithGenerics,
        traitPath,
        traitTail: rustTypePathTail(traitPath),
        targetWithGenerics,
        targetPath,
        targetTail: rustTypePathTail(targetPath),
        hasExplicitGenerics: traitWithGenerics.includes("<") || targetWithGenerics.includes("<"),
      };
    }
    const targetWithGenerics = normalizeRustTypeExpr(rest);
    if (!isValidRustTypeOrTraitExpr(targetWithGenerics)) {
      return undefined;
    }
    const targetPath = stripRustGenericsFromExpr(targetWithGenerics);
    return {
      raw: normalizeRustTypeExpr(stripTrailingRustWhereAndBrace(cleaned)),
      moduleContainers,
      hasImplKeyword: true,
      isTraitImpl: false,
      targetWithGenerics,
      targetPath,
      targetTail: rustTypePathTail(targetPath),
      hasExplicitGenerics: targetWithGenerics.includes("<"),
    };
  }

  // Trait-`for`-Type shorthand without leading `impl ` (e.g. `Drop for Run`,
  // `AsyncWrite for TcpStream<B>`, `fmt::Display for Item`, `inner::Drop for Run`).
  const body = stripTrailingRustWhereAndBrace(cleaned);
  const forIdx = findTopLevelRustFor(body);
  if (forIdx < 0) {
    return undefined;
  }
  const rawTrait = body.slice(0, forIdx).trim();
  const rawTarget = body.slice(forIdx + 3).trim();
  const traitWithGenerics = normalizeRustTypeExpr(rawTrait);
  const targetWithGenerics = normalizeRustTypeExpr(rawTarget);
  if (!isValidRustTypeOrTraitExpr(traitWithGenerics) || !isValidRustTypeOrTraitExpr(targetWithGenerics)) {
    return undefined;
  }
  const traitPath = stripRustGenericsFromExpr(traitWithGenerics);
  const targetPath = stripRustGenericsFromExpr(targetWithGenerics);
  return {
    raw: normalizeRustTypeExpr(body),
    moduleContainers: [],
    hasImplKeyword: false,
    isTraitImpl: true,
    traitWithGenerics,
    traitPath,
    traitTail: rustTypePathTail(traitPath),
    targetWithGenerics,
    targetPath,
    targetTail: rustTypePathTail(targetPath),
    hasExplicitGenerics: traitWithGenerics.includes("<") || targetWithGenerics.includes("<"),
  };
}

export interface ParsedRustTraitImplMemberSpec {
  /** Normalized trait-impl container spec (`isTraitImpl === true`). */
  implSpec: ParsedRustImplSpec;
  /** Container prefix before the trailing `::member`. */
  implRaw: string;
  /** Associated member identifier after the final depth-0 `::` on the RHS of `for`. */
  memberName: string;
}

function findLastDepthZeroDoubleColon(text: string): number {
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") {
      paren += 1;
    } else if (ch === ")" && paren > 0) {
      paren -= 1;
    } else if (ch === "[") {
      bracket += 1;
    } else if (ch === "]" && bracket > 0) {
      bracket -= 1;
    } else if (ch === "<") {
      angle += 1;
    } else if (ch === ">" && angle > 0 && text[i - 1] !== "-" && text[i - 1] !== "=") {
      angle -= 1;
    } else if (paren === 0 && bracket === 0 && angle === 0 && ch === ":" && text[i + 1] === ":") {
      last = i;
      i += 1;
    }
  }
  return last;
}

/** Parse a Rust trait-impl member target such as `SeamSubject for Probe::start`,
 *  `impl SeamSubject for Probe::start`, `impl<'a> SeamSubject for Probe<'a>::start`,
 *  `fmt::Display for Item::fmt`, or `mod_a::SeamSubject for Probe::start`.
 *  Returns `undefined` for pure impl-block targets or non-member specs. */
export function parseRustTraitImplMemberSpec(rawSpec: string): ParsedRustTraitImplMemberSpec | undefined {
  const cleaned = stripRustCommentsForImpl(rawSpec).trim();
  if (cleaned.length === 0 || cleaned.includes("/") || cleaned.includes("\\") || cleaned.includes("{")) {
    return undefined;
  }
  const forIdx = findTopLevelRustFor(cleaned);
  if (forIdx < 0) {
    return undefined;
  }
  const lhs = cleaned.slice(0, forIdx);
  const rhs = cleaned.slice(forIdx + 3);
  const lastDbl = findLastDepthZeroDoubleColon(rhs);
  if (lastDbl < 0) {
    return undefined;
  }
  const targetExpr = rhs.slice(0, lastDbl).trim();
  const memberName = rhs.slice(lastDbl + 2).trim();
  if (
    targetExpr.length === 0 ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(memberName) ||
    /(?:^|[^A-Za-z0-9_#])where(?=$|[^A-Za-z0-9_])/.test(targetExpr)
  ) {
    return undefined;
  }
  const implRaw = `${lhs}for ${targetExpr}`.trim();
  const implSpec = parseRustImplSpec(implRaw);
  if (implSpec === undefined || !implSpec.isTraitImpl) {
    return undefined;
  }
  return { implSpec, implRaw, memberName };
}

/** True when two Rust `impl` headers refer to the same `impl` block (matching
 *  inherent vs trait kind, target type/generics, and trait type/generics).
 *  Used for LSP-wins deduplication so distinct `impl` blocks on the same type
 *  never collide under overlapping macro-expansion spans. */
export function rustImplHeadersMatch(rawA: string, rawB: string): boolean {
  const a = parseRustImplSpec(rawA);
  const b = parseRustImplSpec(rawB);
  if (a === undefined || b === undefined) {
    return rawA.trim() === rawB.trim();
  }
  if (a.isTraitImpl !== b.isTraitImpl) {
    return false;
  }
  const targetMatches =
    a.targetTail === b.targetTail &&
    (a.targetPath === b.targetPath || a.targetTail === b.targetPath || b.targetTail === a.targetPath);
  if (!targetMatches) {
    return false;
  }
  if (
    a.targetWithGenerics.includes("<") &&
    b.targetWithGenerics.includes("<") &&
    a.targetWithGenerics !== b.targetWithGenerics
  ) {
    return false;
  }
  if (a.isTraitImpl) {
    if (
      a.traitTail === undefined ||
      b.traitTail === undefined ||
      a.traitPath === undefined ||
      b.traitPath === undefined
    ) {
      return false;
    }
    const traitMatches =
      a.traitTail === b.traitTail &&
      (a.traitPath === b.traitPath || a.traitTail === b.traitPath || b.traitTail === a.traitPath);
    if (!traitMatches) {
      return false;
    }
    if (
      a.traitWithGenerics !== undefined &&
      b.traitWithGenerics !== undefined &&
      a.traitWithGenerics.includes("<") &&
      b.traitWithGenerics.includes("<") &&
      a.traitWithGenerics !== b.traitWithGenerics
    ) {
      return false;
    }
  }
  return true;
}

function skipRustAttributeBracket(text: string, start: number): number {
  if (text[start] !== "#") {
    return start;
  }
  let i = start + 1;
  if (text[i] === "!") {
    i += 1;
  }
  while (i < text.length && /\s/.test(text[i])) {
    i += 1;
  }
  if (text[i] !== "[") {
    return start;
  }
  let depth = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || (ch === "b" && text[i + 1] === '"')) {
      i += ch === "b" ? 2 : 1;
      while (i < text.length) {
        if (text[i] === "\\") i += 2;
        else if (text[i] === '"') break;
        else i += 1;
      }
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return text.length;
}

/** Extract the normalized disk header of a Rust `impl` block starting at
 *  `defLine0` (falling back to `effStartLine0`), stripping leading attributes,
 *  comments, `where` clauses, and `{ ... }` bodies. */
export function extractRustImplDiskHeader(
  lines: readonly string[],
  defLine0: number,
  effStartLine0: number,
  effEndLine0: number,
): string | undefined {
  if (lines.length === 0) {
    return undefined;
  }
  const tryFrom = (start0: number): string | undefined => {
    const clampedStart = Math.max(0, Math.min(lines.length - 1, start0));
    const clampedEnd = Math.min(lines.length - 1, Math.max(clampedStart, effEndLine0), clampedStart + 30);
    const chunk = lines.slice(clampedStart, clampedEnd + 1).join("\n");
    let i = 0;
    while (i < chunk.length) {
      if (/\s/.test(chunk[i])) {
        i += 1;
        continue;
      }
      if (chunk[i] === "/" && chunk[i + 1] === "/") {
        const nl = chunk.indexOf("\n", i + 2);
        if (nl < 0) return undefined;
        i = nl + 1;
        continue;
      }
      if (chunk[i] === "/" && chunk[i + 1] === "*") {
        i = skipRustBlockComment(chunk, i);
        continue;
      }
      if (chunk[i] === "#") {
        const attrEnd = skipRustAttributeBracket(chunk, i);
        if (attrEnd > i) {
          i = attrEnd;
          continue;
        }
      }
      break;
    }
    const cleaned = stripRustCommentsForImpl(chunk.slice(i)).trimStart();
    if (!/^(?:(?:default|unsafe)\s+)*impl(?=\s|<)/.test(cleaned)) {
      return undefined;
    }
    const header = stripTrailingRustWhereAndBrace(cleaned);
    if (header.length === 0) {
      return undefined;
    }
    return normalizeRustTypeExpr(header);
  };
  return tryFrom(defLine0) ?? (effStartLine0 < defLine0 ? tryFrom(effStartLine0) : undefined);
}

function normalizeRustImplExactForm(raw: string): string {
  const cleaned = stripRustCommentsForImpl(raw).trim();
  const stripped = stripTrailingRustWhereAndBrace(cleaned).replace(/^(?:(?:default|unsafe)\s+)+/, "");
  return normalizeRustTypeExpr(stripped);
}

function stripRustTrailingGenericArgs(queryName: string): string | undefined {
  const trimmed = queryName.trim();
  const lt = trimmed.indexOf("<");
  if (lt <= 0 || !trimmed.endsWith(">")) {
    return undefined;
  }
  const end = findBalancedRustAngleEnd(trimmed, lt);
  if (end !== trimmed.length) {
    return undefined;
  }
  const base = trimmed.slice(0, lt).trim();
  return base.length > 0 && !base.includes("<") && !base.includes(" ") ? base : undefined;
}

const RUST_GENERIC_TYPE_KINDS = new Set<OutlineSymbolKind>(["struct", "enum", "trait", "type"]);

/** Classify a CLI target token for `body`, `callers`, and `refs` into an
 *  explicit `<file>::<sym>` / `<file>:<line>` target, a workspace bare-symbol
 *  target (`collectUsageWindows`, `ShardCore::admit_writes`, `Table.Size`,
 *  `Options::BloomFalsePositive`, or Rust `impl` targets like `impl Tape` /
 *  `Drop for Run`), or invalid syntax. Missing file-path targets (containing
 *  `/`, `\`, or a recognized file extension before `::`/`:`) always classify as
 *  `"file"` so they never silently fall back to bare-symbol search. */
export function classifyTargetInput(
  raw: string,
  fileExists: (filePath: string) => boolean,
): TargetInputClassification {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { kind: "invalid" };
  }
  const parsed = parseCallableTargetSpec(trimmed);
  if (parsed !== undefined) {
    if (parsed.kind === "line") {
      return { kind: "file", parsed };
    }
    if (fileExists(parsed.filePath) || looksLikeFilePathToken(parsed.filePath)) {
      return { kind: "file", parsed };
    }
    if (
      trimmed.startsWith("::") ||
      trimmed.endsWith("::") ||
      trimmed.includes(":::")
    ) {
      return { kind: "invalid" };
    }
    if (hasOuterWhitespace(trimmed)) {
      if (
        !trimmed.includes("/") &&
        !trimmed.includes("\\") &&
        !hasStraySingleColon(stripTrailingRustWhereAndBrace(trimmed)) &&
        (parseRustImplSpec(trimmed) !== undefined || parseRustTraitImplMemberSpec(trimmed) !== undefined)
      ) {
        return { kind: "bare-symbol", symbolSpec: trimmed };
      }
      return { kind: "invalid" };
    }
    if (hasStraySingleColon(trimmed)) {
      return { kind: "invalid" };
    }
    return { kind: "bare-symbol", symbolSpec: trimmed };
  }
  if (
    !trimmed.includes("/") &&
    !trimmed.includes("\\") &&
    !trimmed.startsWith("::") &&
    !trimmed.endsWith("::") &&
    !trimmed.includes(":::") &&
    !fileExists(trimmed) &&
    !hasStraySingleColon(stripTrailingRustWhereAndBrace(trimmed)) &&
    (parseRustImplSpec(trimmed) !== undefined || parseRustTraitImplMemberSpec(trimmed) !== undefined)
  ) {
    return { kind: "bare-symbol", symbolSpec: trimmed };
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    trimmed.startsWith(".") ||
    trimmed.endsWith(".") ||
    fileExists(trimmed) ||
    hasOuterWhitespace(trimmed)
  ) {
    return { kind: "invalid" };
  }
  return { kind: "bare-symbol", symbolSpec: trimmed };
}

function callableKindsFor(kindScheme: KindScheme, languageId?: string): ReadonlySet<number> {
  // LSP 1-based: Method=6, Property=7 (C# callable property getters/setters),
  // Constructor=9, Function=12, Operator=25; VS Code 0-based shifts by -1.
  if (languageId === "csharp") {
    return kindScheme === "lsp" ? new Set([6, 7, 9, 12, 25]) : new Set([5, 6, 8, 11, 24]);
  }
  return kindScheme === "lsp" ? new Set([6, 9, 12]) : new Set([5, 8, 11]);
}

function isCSharpNamespaceKind(kind: number, kindScheme: KindScheme): boolean {
  return (kindScheme === "lsp" ? kind : kind + 1) === 3;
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
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "<" && bracket === 0) {
      angle += 1;
    } else if (ch === ">" && bracket === 0 && angle > 0 && raw[i - 1] !== "-" && raw[i - 1] !== "=") {
      angle -= 1;
    } else if (ch === "[" && angle === 0 && (bracket > 0 || (i > 0 && /[A-Za-z0-9_$]/.test(raw[i - 1])))) {
      bracket += 1;
    } else if (ch === "]" && angle === 0 && bracket > 0) {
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
    const stripped = stripTypeParams(expr).trim();
    const unwrapped = /^\(\s*\*?\s*[\p{L}_][\p{L}\p{Nd}_.:$]*\s*\)$/u.test(stripped)
      ? stripped.slice(1, -1).trim()
      : stripped;
    const clean = unwrapped.replace(/^\*+/, "").trim();
    if (clean.length > 0) {
      aliases.add(clean);
      if (!/[\[\]()]/.test(clean)) {
        const tail = clean.split(/::|\./).pop();
        if (tail !== undefined && tail.length > 0) {
          aliases.add(tail);
          return tail;
        }
      }
      return clean;
    }
    return trimmed;
  };

  if (/^(?:(?:default|unsafe)\s+)*impl\b/.test(trimmed)) {
    const rest = trimmed.replace(/^(?:(?:default|unsafe)\s+)*impl\b/, "").trim();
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
  typeParams?: string;
  typeArity?: number;
  paramList?: string;
  signatureLabel?: string;
  primaryContainers: string[];
  containerAliasLayers: string[][];
  range: RawRange;
  selectionRange?: RawRange;
  kind: number;
  parentKind?: OutlineSymbolKind;
  insideCallable?: boolean;
  enclosingRustBlocks?: EnclosingRustBlock[];
}

function parentContainerKind(
  rawName: string,
  rawKind: number,
  kindScheme: KindScheme,
  languageId: string | undefined,
): OutlineSymbolKind | undefined {
  const k = kindScheme === "lsp" ? rawKind : rawKind + 1;
  if (languageId === "rust" && /^(?:(?:default|unsafe)\s+)*impl\b/.test(rawName.trim())) {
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
  lines?: readonly string[],
  parentKind?: OutlineSymbolKind,
  ancestorPrimary: readonly string[] = [],
  ancestorAliases: readonly (readonly string[])[] = [],
  out: FlattenedCallable[] = [],
  insideCallable = false,
  ancestorRustBlocks: readonly EnclosingRustBlock[] = [],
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
      detail?: unknown;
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
    // Unwrap C# `SymbolKind.Namespace` (3) transparently so top-level types and
    // their members never acquire namespace prefixes inside single-file specs.
    if (languageId === "csharp" && isCSharpNamespaceKind(obj.kind, kindScheme)) {
      if (Array.isArray(obj.children) && obj.children.length > 0) {
        flattenCallables(
          obj.children,
          allowedKinds,
          kindScheme,
          languageId,
          lines,
          parentKind,
          ancestorPrimary,
          ancestorAliases,
          out,
          insideCallable,
          ancestorRustBlocks,
        );
      }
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

    const isAllowed = allowedKinds.has(obj.kind);
    if (isAllowed) {
      if (languageId === "csharp") {
        const csParsed = parseCSharpDocSymbolWithSource(
          obj.name,
          typeof obj.detail === "string" ? obj.detail : undefined,
          obj.kind,
          kindScheme,
          range,
          selectionRange,
          lines,
        );
        out.push({
          rawName: obj.name,
          bareName: csParsed.bareName,
          ...(csParsed.typeParams !== undefined ? { typeParams: csParsed.typeParams } : {}),
          typeArity: csharpTypeParamArity(csParsed.typeParams),
          ...(csParsed.paramList !== undefined ? { paramList: csParsed.paramList } : {}),
          signatureLabel: csParsed.signatureLabel,
          primaryContainers: [...ownPrimary],
          containerAliasLayers: ownAliases.map((layer) => [...layer]),
          range,
          ...(selectionRange !== undefined ? { selectionRange } : {}),
          kind: obj.kind,
          ...(parentKind !== undefined ? { parentKind } : {}),
          insideCallable,
        });
      } else {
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
          insideCallable,
          ...(ancestorRustBlocks.length > 0 ? { enclosingRustBlocks: [...ancestorRustBlocks] } : {}),
        });
      }
    }

    if (Array.isArray(obj.children) && obj.children.length > 0) {
      const parsed = containerAliasesFor(obj.name);
      const nextParentKind =
        parentContainerKind(obj.name, obj.kind, kindScheme, languageId) ??
        (isAllowed ? (ownPrimary.length > 0 ? "method" : "function") : undefined);
      let nextRustBlocks = ancestorRustBlocks;
      if (languageId === "rust" && (nextParentKind === "impl" || nextParentKind === "module")) {
        const effEnd = effectiveRangeEndLine0(range);
        const effStart = lines !== undefined ? effectiveRangeStartLine0(range, lines, languageId, effEnd) : range.start.line;
        const maxLineIdx = lines !== undefined && lines.length > 0 ? lines.length - 1 : effEnd;
        const clampedEnd = Math.min(maxLineIdx, Math.max(effStart, effEnd));
        const defLine0 = Math.min(clampedEnd, Math.max(effStart, selectionRange?.start.line ?? effStart));
        nextRustBlocks = [
          ...ancestorRustBlocks,
          {
            kind: nextParentKind,
            defLine0,
            effStartLine0: effStart,
            effEndLine0: clampedEnd,
            rawName: obj.name.trim(),
          },
        ];
      }
      flattenCallables(
        obj.children,
        allowedKinds,
        kindScheme,
        languageId,
        lines,
        nextParentKind,
        [...ownPrimary, parsed.primary],
        [...ownAliases, parsed.aliases],
        out,
        insideCallable || isAllowed,
        nextRustBlocks,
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
  kindScheme: KindScheme = "lsp",
): SourceCursor {
  const sel = entry.selectionRange;
  if (lines === undefined || lines.length === 0) {
    const start = sel?.start ?? entry.range.start;
    return { uri, line: start.line, character: start.character };
  }

  if (sel !== undefined && sel.start.line >= 0 && sel.start.line < lines.length) {
    // Roslyn places C# operator selectionRange directly on the operator token
    // (`<`, `+`, `==`) or conversion target type (`int`, `List`); moving it onto
    // the `operator`/`implicit` keyword makes `prepareCallHierarchy` return `[]`.
    if (languageId === "csharp" && isCSharpOperatorKind(entry.kind, kindScheme)) {
      return { uri, line: sel.start.line, character: sel.start.character };
    }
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

/** Split a qualified symbol/callable spec on `::` or `.` ONLY at depth 0
 *  outside `(...)`, `<...>`, and `[...]`, preserving dotted parameter types
 *  such as `MemStore.Parse(System.ReadOnlySpan<byte>)`. */
export function splitQualifiedCallableSpec(spec: string): { containers: string[]; name: string } {
  const trimmed = spec.trim();
  const goRecv = /^\(\s*\*?\s*([^)]+)\s*\)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  if (goRecv !== null) {
    return { containers: [containerAliasesFor(goRecv[1]).primary], name: goRecv[2] };
  }
  const parts: string[] = [];
  let paren = 0;
  let angle = 0;
  let bracket = 0;
  let start = 0;
  for (let i = 0; i < trimmed.length; i++) {
    if (paren === 0 && angle === 0 && bracket === 0) {
      const opEnd = matchCSharpOperatorTokenEnd(trimmed, i);
      if (opEnd > i) {
        i = opEnd - 1;
        continue;
      }
    }
    const ch = trimmed[i];
    if (ch === "(") {
      paren += 1;
      continue;
    }
    if (ch === ")" && paren > 0) {
      paren -= 1;
      continue;
    }
    if (ch === "<") {
      angle += 1;
      continue;
    }
    if (ch === ">" && angle > 0) {
      angle -= 1;
      continue;
    }
    if (ch === "[") {
      bracket += 1;
      continue;
    }
    if (ch === "]" && bracket > 0) {
      bracket -= 1;
      continue;
    }
    if (paren === 0 && angle === 0 && bracket === 0) {
      if (ch === ":" && trimmed[i + 1] === ":") {
        const seg = trimmed.slice(start, i);
        if (seg.length > 0) {
          parts.push(seg);
        }
        start = i + 2;
        i += 1;
        continue;
      }
      if (ch === ".") {
        const seg = trimmed.slice(start, i);
        if (seg.length > 0) {
          parts.push(seg);
        }
        start = i + 1;
      }
    }
  }
  const tail = trimmed.slice(start);
  if (tail.length > 0) {
    parts.push(tail);
  }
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
): Array<{ entry: FlattenedCallable; resolved: ResolvedCallableTarget }> {
  if (candidates.length <= 1) {
    return [...candidates];
  }
  const dropped = new Set<number>();
  const symbolOverride = new Map<number, string>();
  const entryOverride = new Map<number, FlattenedCallable>();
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
          if (!entryOverride.has(b) && outer.entry.primaryContainers.length < inner.entry.primaryContainers.length) {
            entryOverride.set(b, { ...inner.entry, primaryContainers: [...outer.entry.primaryContainers] });
          }
          break;
        }
      }
    }
  }
  const out: Array<{ entry: FlattenedCallable; resolved: ResolvedCallableTarget }> = [];
  for (let i = 0; i < candidates.length; i++) {
    if (dropped.has(i)) {
      continue;
    }
    const base = candidates[i].resolved;
    const override = symbolOverride.get(i);
    const entry = entryOverride.get(i) ?? candidates[i].entry;
    out.push({ entry, resolved: override !== undefined ? { ...base, symbol: override } : base });
  }
  return out;
}

interface SameFileRustTrait {
  moduleContainers: readonly string[];
  name: string;
}

function rustModuleBlockName(rawName: string | undefined): string | undefined {
  if (rawName === undefined) {
    return undefined;
  }
  const stripped = rawName
    .trim()
    .replace(/^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+/, "")
    .trim();
  if (stripped.length === 0) {
    return undefined;
  }
  return containerAliasesFor(stripped).primary;
}

function collectRustTraitsFromRaw(
  raw: unknown,
  kindScheme: KindScheme,
  lines?: readonly string[],
): SameFileRustTrait[] {
  const traits: SameFileRustTrait[] = [];
  const seen = new Set<string>();
  const addTrait = (mods: readonly string[], name: string): void => {
    if (name.length === 0) {
      return;
    }
    const key = `${mods.join("::")}\u0000${name}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    traits.push({ moduleContainers: [...mods], name });
  };
  const walk = (nodes: unknown, mods: readonly string[]): void => {
    if (!Array.isArray(nodes)) {
      return;
    }
    for (const item of nodes) {
      if (item === null || typeof item !== "object") {
        continue;
      }
      const obj = item as { name?: unknown; kind?: unknown; children?: unknown };
      let containerKind: OutlineSymbolKind | undefined;
      if (typeof obj.name === "string" && typeof obj.kind === "number") {
        containerKind = parentContainerKind(obj.name, obj.kind, kindScheme, "rust");
        if (containerKind === "trait") {
          const clean = stripTypeParams(obj.name).trim();
          const tail = clean.split("::").pop()?.trim();
          if (tail !== undefined && tail.length > 0) {
            addTrait(mods, tail);
          }
        }
      }
      if (
        containerKind === "module" &&
        typeof obj.name === "string" &&
        Array.isArray(obj.children) &&
        obj.children.length > 0
      ) {
        const modName = rustModuleBlockName(obj.name);
        if (modName !== undefined && modName.length > 0) {
          walk(obj.children, [...mods, modName]);
        }
      }
    }
  };
  walk(raw, []);
  if (lines !== undefined && lines.length > 0) {
    const walkMacro = (items: readonly RustWrapperMacroItem[], mods: readonly string[]): void => {
      for (const item of items) {
        if (item.kind === "trait" && item.name.length > 0) {
          addTrait(mods, item.name);
        }
        if (item.kind === "module" && item.children.length > 0) {
          const modName = rustModuleBlockName(item.name) ?? item.name;
          walkMacro(item.children, [...mods, modName]);
        }
      }
    };
    for (const item of scanRustWrapperMacros(lines)) {
      const hostMods: string[] = [];
      for (const h of item.hostContainers) {
        if (h.kind === "module") {
          const modName = rustModuleBlockName(h.rawName);
          if (modName !== undefined && modName.length > 0) {
            hostMods.push(modName);
          }
        }
      }
      walkMacro([item], hostMods);
    }
  }
  return traits;
}

function matchSameFileRustTrait(
  traitPath: string,
  implModuleContainers: readonly string[],
  sameFileTraits: readonly SameFileRustTrait[] | undefined,
): { matched: SameFileRustTrait; traitQueryPath?: string } | undefined {
  if (sameFileTraits === undefined || sameFileTraits.length === 0) {
    return undefined;
  }
  const trimmed = traitPath.trim();
  if (trimmed.length === 0 || trimmed.startsWith("::")) {
    return undefined;
  }
  const rawSegs = trimmed.split("::").map((s) => s.trim());
  if (rawSegs.some((s) => s.length === 0)) {
    return undefined;
  }
  // `crate::...` is crate-root-relative and may point into another file; do
  // not match it against nested same-file modules by tail name.
  if (rawSegs[0] === "crate") {
    return undefined;
  }

  const baseMods = [...implModuleContainers];
  let idx = 0;
  if (rawSegs[0] === "self") {
    idx = 1;
  } else {
    while (idx < rawSegs.length && rawSegs[idx] === "super") {
      if (baseMods.length === 0) {
        return undefined;
      }
      baseMods.pop();
      idx += 1;
    }
  }

  const relSegs = rawSegs.slice(idx);
  if (relSegs.length === 0 || relSegs.some((s) => s === "crate" || s === "super" || s === "self")) {
    return undefined;
  }
  const targetName = relSegs[relSegs.length - 1];
  const targetMods = [...baseMods, ...relSegs.slice(0, -1)];

  const exactMatches = sameFileTraits.filter(
    (t) =>
      t.name === targetName &&
      t.moduleContainers.length === targetMods.length &&
      t.moduleContainers.every((m, i) => m === targetMods[i]),
  );
  if (exactMatches.length !== 1) {
    return undefined;
  }
  const matched = exactMatches[0];
  const traitQueryPath =
    matched.moduleContainers.length > 0
      ? [...matched.moduleContainers, matched.name].join("::")
      : undefined;
  return { matched, ...(traitQueryPath !== undefined ? { traitQueryPath } : {}) };
}

function directRustImplParsed(
  parentKind: OutlineSymbolKind | undefined,
  enclosingRustBlocks: readonly EnclosingRustBlock[] | undefined,
  lines: readonly string[] | undefined,
): { block: EnclosingRustBlock; diskHeader?: string; parsed: ParsedRustImplSpec } | undefined {
  if (parentKind !== "impl" || enclosingRustBlocks === undefined || enclosingRustBlocks.length === 0) {
    return undefined;
  }
  const block = enclosingRustBlocks[enclosingRustBlocks.length - 1];
  if (block.kind !== "impl") {
    return undefined;
  }
  const diskHeader =
    lines !== undefined
      ? extractRustImplDiskHeader(lines, block.defLine0, block.effStartLine0, block.effEndLine0)
      : undefined;
  const parsed =
    (diskHeader !== undefined ? parseRustImplSpec(diskHeader) : undefined) ??
    (block.rawName !== undefined ? parseRustImplSpec(block.rawName.trim()) : undefined);
  if (parsed === undefined) {
    return undefined;
  }
  return {
    block,
    ...(diskHeader !== undefined ? { diskHeader } : {}),
    parsed,
  };
}

function resolveEnclosingRustTraitImpl(
  parentKind: OutlineSymbolKind | undefined,
  enclosingRustBlocks: readonly EnclosingRustBlock[] | undefined,
  lines: readonly string[] | undefined,
  sameFileTraits: readonly SameFileRustTrait[] | undefined,
): EnclosingRustTraitImpl | undefined {
  const implInfo = directRustImplParsed(parentKind, enclosingRustBlocks, lines);
  if (
    implInfo === undefined ||
    !implInfo.parsed.isTraitImpl ||
    implInfo.parsed.traitPath === undefined ||
    implInfo.parsed.traitTail === undefined
  ) {
    return undefined;
  }
  const implModuleContainers: string[] = [];
  if (enclosingRustBlocks !== undefined) {
    for (let i = 0; i < enclosingRustBlocks.length - 1; i++) {
      const b = enclosingRustBlocks[i];
      if (b.kind === "module") {
        const modName = rustModuleBlockName(b.rawName);
        if (modName !== undefined && modName.length > 0) {
          implModuleContainers.push(modName);
        }
      }
    }
  }
  const sameFileMatch = matchSameFileRustTrait(implInfo.parsed.traitPath, implModuleContainers, sameFileTraits);
  return {
    traitPath: implInfo.parsed.traitPath,
    traitTail: implInfo.parsed.traitTail,
    targetType: implInfo.parsed.targetPath,
    traitInSameFile: sameFileMatch !== undefined,
    ...(sameFileMatch?.traitQueryPath !== undefined ? { traitQueryPath: sameFileMatch.traitQueryPath } : {}),
  };
}

function formatRustMemberAmbiguousLabels<
  T extends {
    entry: {
      bareName: string;
      primaryContainers: readonly string[];
      parentKind?: OutlineSymbolKind;
      enclosingRustBlocks?: readonly EnclosingRustBlock[];
    };
    resolved: {
      symbol: string;
      enclosingRustTraitImpl?: EnclosingRustTraitImpl;
    };
  },
>(items: readonly T[], lines: readonly string[] | undefined): string[] {
  const baseLabels = items.map((item) => {
    const traitImpl = item.resolved.enclosingRustTraitImpl;
    if (traitImpl !== undefined) {
      const modContainers = item.entry.primaryContainers.slice(0, -1);
      const modPrefix = modContainers.length > 0 ? `${modContainers.join("::")}::` : "";
      return `${modPrefix}${traitImpl.traitPath} for ${traitImpl.targetType}::${item.entry.bareName}`;
    }
    return item.resolved.symbol;
  });

  // If two generic specializations (e.g. `impl Trait for Probe<i32>` vs `Probe<u32>`)
  // collapse onto the same erased label, preserve explicit generics from the impl header.
  const counts = new Map<string, number>();
  for (const label of baseLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return items.map((item, idx) => {
    const base = baseLabels[idx];
    if ((counts.get(base) ?? 0) <= 1 || item.resolved.enclosingRustTraitImpl === undefined) {
      return base;
    }
    const implInfo = directRustImplParsed(item.entry.parentKind, item.entry.enclosingRustBlocks, lines);
    if (implInfo === undefined || !implInfo.parsed.isTraitImpl) {
      return base;
    }
    const modContainers = item.entry.primaryContainers.slice(0, -1);
    const modPrefix = modContainers.length > 0 ? `${modContainers.join("::")}::` : "";
    const traitExpr =
      implInfo.parsed.traitWithGenerics ??
      implInfo.parsed.traitPath ??
      item.resolved.enclosingRustTraitImpl.traitPath;
    return `${modPrefix}${traitExpr} for ${implInfo.parsed.targetWithGenerics}::${item.entry.bareName}`;
  });
}

function narrowQualifiedByContainerSpecificity<
  T extends {
    entry: {
      primaryContainers: readonly string[];
      containerAliasLayers: readonly (readonly string[])[];
      parentKind?: OutlineSymbolKind;
    };
  },
>(
  items: readonly T[],
  parsedContainers: readonly string[],
  languageId: string | undefined,
): T[] {
  let surviving = [...items];
  if (surviving.length <= 1 || parsedContainers.length === 0) {
    return surviving;
  }
  const exactPrimary = surviving.filter(
    (p) =>
      p.entry.primaryContainers.length === parsedContainers.length &&
      p.entry.primaryContainers.every((c, idx) => c === parsedContainers[idx]),
  );
  if (exactPrimary.length > 0 && exactPrimary.length < surviving.length) {
    surviving = exactPrimary;
  }
  if (surviving.length > 1) {
    const exactAlias = surviving.filter(
      (p) =>
        p.entry.containerAliasLayers.length === parsedContainers.length &&
        matchesContainerSuffix(p.entry.containerAliasLayers, parsedContainers),
    );
    if (exactAlias.length > 0 && exactAlias.length < surviving.length) {
      surviving = exactAlias;
    }
  }
  if (surviving.length > 1) {
    const primaryMatches = surviving.filter((p) =>
      matchesContainerSuffix(
        p.entry.primaryContainers.map((c) => [c]),
        parsedContainers,
      ),
    );
    if (primaryMatches.length > 0 && primaryMatches.length < surviving.length) {
      surviving = primaryMatches;
    }
  }
  if (languageId === "rust" && surviving.length > 1) {
    const traitMembers = surviving.filter((p) => p.entry.parentKind === "trait");
    if (traitMembers.length > 0 && traitMembers.length < surviving.length) {
      surviving = traitMembers;
    }
  }
  return surviving;
}

interface MatchableRustImplItem {
  moduleContainers: readonly string[];
  rawName: string;
  parsed: ParsedRustImplSpec;
  rawExact: string;
  diskExact?: string;
  insideCallable: boolean;
  cursor: SourceCursor;
}

function selectMatchingRustImplItemsWithTier<T extends MatchableRustImplItem>(
  indexed: readonly T[],
  rawImplSpec: string,
  parsedQuery: ParsedRustImplSpec,
): { items: T[]; tier: number } {
  if (indexed.length === 0) {
    return { items: [], tier: 0 };
  }
  const trimmedSpec = rawImplSpec.trim();
  const buildSpecWithoutMod = (spec: string, modContainers: readonly string[]): string => {
    if (modContainers.length === 0) {
      return spec;
    }
    const prefix = `${modContainers.join("::")}::`;
    return spec.startsWith(prefix) ? spec.slice(prefix.length).trim() : spec;
  };

  // For shorthand `a::b for Target` without `impl`, try BOTH trait path `a::b`
  // (e.g. `fmt::Display for Item`) AND module-scoped splits (`inner::Drop for Run`).
  const queryVariants: ParsedRustImplSpec[] = [parsedQuery];
  if (
    !parsedQuery.hasImplKeyword &&
    parsedQuery.isTraitImpl &&
    parsedQuery.moduleContainers.length === 0 &&
    parsedQuery.traitWithGenerics !== undefined &&
    parsedQuery.traitWithGenerics.includes("::")
  ) {
    const segs = splitDepthZeroRustSegments(parsedQuery.traitWithGenerics);
    for (let split = 1; split < segs.length; split++) {
      const modPart = segs.slice(0, split);
      if (!modPart.every((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s))) {
        break;
      }
      const traitExpr = segs.slice(split).join("::");
      const traitPath = stripRustGenericsFromExpr(traitExpr);
      queryVariants.push({
        ...parsedQuery,
        moduleContainers: modPart,
        traitWithGenerics: traitExpr,
        traitPath,
        traitTail: rustTypePathTail(traitPath),
      });
    }
  }

  const matchesModules = (
    entryMods: readonly string[],
    queryMods: readonly string[],
    requireTopLevel: boolean,
  ): boolean => {
    if (queryMods.length > 0) {
      if (entryMods.length < queryMods.length) {
        return false;
      }
      const offset = entryMods.length - queryMods.length;
      for (let i = 0; i < queryMods.length; i++) {
        if (entryMods[offset + i] !== queryMods[i]) {
          return false;
        }
      }
      return true;
    }
    return requireTopLevel ? entryMods.length === 0 : true;
  };

  const matchWithVariant = (
    q: ParsedRustImplSpec,
    requireTopLevel: boolean,
  ): { matches: T[]; tier: number } => {
    const basePool = indexed.filter(
      (item) =>
        item.parsed.isTraitImpl === q.isTraitImpl &&
        matchesModules(item.moduleContainers, q.moduleContainers, requireTopLevel),
    );
    if (basePool.length === 0) {
      return { matches: [], tier: 0 };
    }
    const specNoMod = buildSpecWithoutMod(trimmedSpec, q.moduleContainers);
    const queryExact = normalizeRustImplExactForm(specNoMod);

    // Tier 1: Exact rawName or exact normalized disk header match.
    const tier1 = basePool.filter(
      (item) =>
        (q.moduleContainers.length === 0 && item.rawName.trim() === trimmedSpec) ||
        item.rawExact === queryExact ||
        (item.diskExact !== undefined && item.diskExact === queryExact),
    );
    if (tier1.length > 0) {
      return { matches: tier1, tier: 1 };
    }

    // Tier 2: Generic-preserving (trait?, target) match.
    const tier2 = basePool.filter(
      (item) =>
        item.parsed.targetWithGenerics === q.targetWithGenerics &&
        (!q.isTraitImpl || item.parsed.traitWithGenerics === q.traitWithGenerics),
    );
    if (tier2.length > 0) {
      return { matches: tier2, tier: 2 };
    }

    // Tier 3: Generic-erased exact path (traitPath?, targetPath) match.
    const tier3 = basePool.filter(
      (item) =>
        item.parsed.targetPath === q.targetPath &&
        (!q.isTraitImpl || item.parsed.traitPath === q.traitPath),
    );
    if (tier3.length > 0) {
      return { matches: tier3, tier: 3 };
    }

    // Tier 4: Generic-erased tail segment (traitTail?, targetTail) match.
    const tier4 = basePool.filter(
      (item) =>
        item.parsed.targetTail === q.targetTail &&
        (!q.isTraitImpl || item.parsed.traitTail === q.traitTail),
    );
    if (tier4.length > 0) {
      return { matches: tier4, tier: 4 };
    }

    return { matches: [], tier: 0 };
  };

  let surviving: T[] = [];
  let winningQuery: ParsedRustImplSpec = parsedQuery;
  let winningTier = 0;

  // Prefer top-level impls when no module container was specified, while letting
  // explicit module-split trait interpretations (`inner::Drop for Run` at Tier 2)
  // beat a tail-only top-level fallback (Tier 4). Fall back to nested-module
  // impls only if neither top-level nor module-split passes matched.
  if (parsedQuery.moduleContainers.length === 0) {
    const primaryPasses: Array<{ q: ParsedRustImplSpec; requireTopLevel: boolean }> = [
      { q: parsedQuery, requireTopLevel: true },
      ...queryVariants.slice(1).map((q) => ({ q, requireTopLevel: false })),
    ];
    let bestTier = Infinity;
    for (const pass of primaryPasses) {
      const res = matchWithVariant(pass.q, pass.requireTopLevel);
      if (res.matches.length > 0 && res.tier < bestTier) {
        bestTier = res.tier;
        surviving = res.matches;
        winningQuery = pass.q;
        winningTier = res.tier;
      }
    }
    if (surviving.length === 0) {
      const fallback = matchWithVariant(parsedQuery, false);
      if (fallback.matches.length > 0) {
        surviving = fallback.matches;
        winningQuery = parsedQuery;
        winningTier = fallback.tier;
      }
    }
  } else {
    const res = matchWithVariant(parsedQuery, false);
    if (res.matches.length > 0) {
      surviving = res.matches;
      winningQuery = parsedQuery;
      winningTier = res.tier;
    }
  }

  const dedup = new Map<string, T>();
  for (const item of surviving) {
    const key = canonicalCursorKey(item.cursor);
    if (!dedup.has(key)) {
      dedup.set(key, item);
    }
  }
  surviving = [...dedup.values()];

  if (surviving.length > 1) {
    const nonLocal = surviving.filter((item) => !item.insideCallable);
    if (nonLocal.length > 0 && nonLocal.length < surviving.length) {
      surviving = nonLocal;
    }
  }
  if (surviving.length > 1 && winningQuery.moduleContainers.length > 0) {
    const exactModLen = surviving.filter(
      (item) => item.moduleContainers.length === winningQuery.moduleContainers.length,
    );
    if (exactModLen.length > 0 && exactModLen.length < surviving.length) {
      surviving = exactModLen;
    }
  }
  return { items: surviving, tier: surviving.length > 0 ? winningTier : 0 };
}

function selectMatchingRustImplItems<T extends MatchableRustImplItem>(
  indexed: readonly T[],
  rawImplSpec: string,
  parsedQuery: ParsedRustImplSpec,
): T[] {
  return selectMatchingRustImplItemsWithTier(indexed, rawImplSpec, parsedQuery).items;
}

function toResolvedTarget(
  uri: string,
  entry: FlattenedCallable,
  lines: readonly string[] | undefined,
  kindScheme: KindScheme,
  languageId: string | undefined,
  sameFileTraits?: readonly SameFileRustTrait[],
): ResolvedCallableTarget {
  const cursor = narrowCallableCursor(uri, entry, lines, languageId, kindScheme);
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
  const enclosingRustTraitImpl =
    languageId === "rust"
      ? resolveEnclosingRustTraitImpl(entry.parentKind, entry.enclosingRustBlocks, lines, sameFileTraits)
      : undefined;
  return {
    symbol: formatCallableDisplayName(entry, languageId),
    kind,
    cursor,
    defLine: cursor.line + 1,
    rangeStartLine: effStart + 1,
    rangeEndLine: effEnd + 1,
    ...(enclosingRustTraitImpl !== undefined ? { enclosingRustTraitImpl } : {}),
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
  const lines = rawText.replace(/^\uFEFF/, "").split(/\r?\n/);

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

  const callables = flattenCallables(rawSymbols, callableKindsFor(kindScheme, languageId), kindScheme, languageId, lines);
  if (languageId === "rust") {
    appendRustWrapperMacroCallables(callables, lines, kindScheme);
  }
  const sameFileTraits =
    languageId === "rust" ? collectRustTraitsFromRaw(rawSymbols, kindScheme, lines) : undefined;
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
  const isCSharpPrimaryCtorType = (entry: FlattenedCallable): boolean => {
    const lineIdx = entry.selectionRange?.start.line ?? entry.range.start.line;
    const head = lines[lineIdx] ?? "";
    const esc = escapeRegex(entry.bareName);
    return new RegExp(`\\b(?:record(?:\\s+(?:class|struct))?|class|struct)\\s+${esc}(?:<[^>]*>)?\\s*\\(`).test(head);
  };
  const csPrimaryCtorFallbackKinds = (): ReadonlySet<number> =>
    kindScheme === "lsp" ? new Set([5, 23]) : new Set([4, 22]);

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
        resolved: toResolvedTarget(uri, entry, lines, kindScheme, languageId, sameFileTraits),
      }));
      const exactLinePairs = pairedAll.filter((p) => p.resolved.defLine === spec.line);
      const exactLine =
        isTsLikeLanguage(languageId) && exactLinePairs.length > 1
          ? collapseTsAssignedNamedFnDuplicates(exactLinePairs, lines).map((p) => ({ resolved: p.resolved, label: undefined }))
          : exactLinePairs.map((p) => ({
              resolved: p.resolved,
              label: languageId === "csharp" ? p.entry.signatureLabel : undefined,
            }));
      if (exactLine.length === 1) {
        return { status: "ok", target: exactLine[0].resolved };
      }
      if (exactLine.length > 1) {
        return {
          status: "ambiguous",
          candidates: exactLine.map((t) => toCandidate(t.resolved.cursor, t.label, t.resolved.kind)),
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
    if (languageId === "csharp") {
      const primaryCtors = flattenCallables(
        rawSymbols,
        csPrimaryCtorFallbackKinds(),
        kindScheme,
        languageId,
        lines,
      ).filter(isCSharpPrimaryCtorType);
      const fallback = resolveLineIn(primaryCtors);
      if (fallback !== undefined) {
        return fallback;
      }
    }
    if (isTsLikeLanguage(languageId)) {
      const varCandidates = flattenCallables(
        rawSymbols,
        variableCallableFallbackKindsFor(kindScheme),
        kindScheme,
        languageId,
        lines,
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

  const trimmedSymbolSpec = spec.symbolSpec.trim();
  const parsedRustTraitImplMember =
    languageId === "rust" ? parseRustTraitImplMemberSpec(trimmedSymbolSpec) : undefined;
  if (parsedRustTraitImplMember !== undefined) {
    interface IndexedRustTraitImplCallable extends MatchableRustImplItem {
      entry: FlattenedCallable;
      resolved: ResolvedCallableTarget;
    }
    const indexed: IndexedRustTraitImplCallable[] = [];
    for (const entry of callables) {
      if (!symbolBareMatches(entry.bareName, parsedRustTraitImplMember.memberName, "rust")) {
        continue;
      }
      const implInfo = directRustImplParsed(entry.parentKind, entry.enclosingRustBlocks, lines);
      if (implInfo === undefined || !implInfo.parsed.isTraitImpl) {
        continue;
      }
      const resolved = toResolvedTarget(uri, entry, lines, kindScheme, languageId, sameFileTraits);
      const blockRaw = (implInfo.block.rawName ?? "").trim();
      indexed.push({
        entry,
        resolved,
        moduleContainers: entry.primaryContainers.slice(0, -1),
        rawName: blockRaw,
        parsed: implInfo.parsed,
        rawExact: normalizeRustImplExactForm(blockRaw),
        ...(implInfo.diskHeader !== undefined ? { diskExact: normalizeRustImplExactForm(implInfo.diskHeader) } : {}),
        insideCallable: entry.insideCallable === true,
        cursor: resolved.cursor,
      });
    }
    const surviving = selectMatchingRustImplItems(
      indexed,
      parsedRustTraitImplMember.implRaw,
      parsedRustTraitImplMember.implSpec,
    );
    if (surviving.length === 0) {
      return {
        status: "not-found",
        message: `no callable symbol named '${spec.symbolSpec}' found in ${filePath}`,
      };
    }
    if (surviving.length === 1) {
      return { status: "ok", target: surviving[0].resolved };
    }
    const labels = formatRustMemberAmbiguousLabels(surviving, lines);
    const candidates = surviving.map((t, idx) => toCandidate(t.resolved.cursor, labels[idx], t.resolved.kind));
    const baseMessage = `multiple callable declarations match '${spec.symbolSpec}' in ${filePath}`;
    const message = hasSameFileAndLabelCollision(candidates)
      ? `${baseMessage}; re-run with <file>:<line>`
      : baseMessage;
    return {
      status: "ambiguous",
      candidates,
      message,
    };
  }

  const parsed = splitQualifiedCallableSpec(spec.symbolSpec);
  const csQuery = languageId === "csharp" ? parseCSharpDocSymbolName(parsed.name) : undefined;
  const matchEntries = (list: readonly FlattenedCallable[]): FlattenedCallable[] =>
    list.filter((entry) => {
      if (languageId === "csharp" ? entry.signatureLabel === spec.symbolSpec : entry.rawName === spec.symbolSpec) {
        return true;
      }
      if (languageId === "csharp" && csQuery !== undefined) {
        if (entry.bareName !== csQuery.bareName) {
          return false;
        }
        if (csQuery.paramList !== undefined && entry.paramList !== csQuery.paramList) {
          return false;
        }
        if (csQuery.typeParams !== undefined) {
          if (isCSharpConversionOperatorName(csQuery.bareName)) {
            if (entry.typeParams !== csQuery.typeParams) {
              return false;
            }
          } else if ((entry.typeArity ?? 0) !== csharpTypeParamArity(csQuery.typeParams)) {
            return false;
          }
        }
        if (parsed.containers.length === 0) {
          return true;
        }
        return matchesContainerSuffix(entry.containerAliasLayers, parsed.containers);
      }
      if (parsed.containers.length === 0) {
        return entry.bareName === parsed.name;
      }
      return entry.bareName === parsed.name && matchesContainerSuffix(entry.containerAliasLayers, parsed.containers);
    });

  let matched = matchEntries(callables);
  if (matched.length === 0 && languageId === "csharp") {
    const primaryCtors = flattenCallables(
      rawSymbols,
      csPrimaryCtorFallbackKinds(),
      kindScheme,
      languageId,
      lines,
    ).filter(isCSharpPrimaryCtorType);
    matched = matchEntries(primaryCtors);
  }
  if (matched.length === 0 && isTsLikeLanguage(languageId)) {
    const varCandidates = flattenCallables(
      rawSymbols,
      variableCallableFallbackKindsFor(kindScheme),
      kindScheme,
      languageId,
      lines,
    ).filter(isJsFunctionEntry);
    matched = matchEntries(varCandidates);
  }

  const dedup = new Map<string, { entry: FlattenedCallable; resolved: ResolvedCallableTarget }>();
  for (const entry of matched) {
    const resolved = toResolvedTarget(uri, entry, lines, kindScheme, languageId, sameFileTraits);
    const key = canonicalCursorKey(resolved.cursor);
    if (!dedup.has(key)) {
      dedup.set(key, { entry, resolved });
    }
  }
  let uniquePairs = [...dedup.values()];
  if (isTsLikeLanguage(languageId) && uniquePairs.length > 1) {
    uniquePairs = collapseTsAssignedNamedFnDuplicates(uniquePairs, lines);
  }
  if (
    languageId === "csharp" &&
    csQuery !== undefined &&
    csQuery.paramList !== undefined &&
    csQuery.typeParams === undefined &&
    uniquePairs.length > 1
  ) {
    const nonGeneric = uniquePairs.filter((p) => (p.entry.typeArity ?? 0) === 0);
    if (nonGeneric.length > 0 && nonGeneric.length < uniquePairs.length) {
      uniquePairs = nonGeneric;
    }
  }
  if (uniquePairs.length > 1) {
    const nonLocal = uniquePairs.filter((p) => p.entry.insideCallable !== true);
    if (nonLocal.length > 0 && nonLocal.length < uniquePairs.length) {
      uniquePairs = nonLocal;
    }
  }
  // On bare queries, prefer top-level declarations over nested methods (matching
  // `resolveAnySymbolTarget`), while keeping member-vs-member collisions ambiguous.
  if (uniquePairs.length > 1 && parsed.containers.length === 0) {
    const topLevel = uniquePairs.filter((p) => p.entry.primaryContainers.length === 0);
    if (topLevel.length > 0 && topLevel.length < uniquePairs.length) {
      uniquePairs = topLevel;
    }
  }
  if (uniquePairs.length > 1 && parsed.containers.length > 0) {
    uniquePairs = narrowQualifiedByContainerSpecificity(uniquePairs, parsed.containers, languageId);
  }
  const rustLabels =
    languageId === "rust" && uniquePairs.length > 1 ? formatRustMemberAmbiguousLabels(uniquePairs, lines) : undefined;
  const unique = uniquePairs.map((p, idx) => ({
    entry: p.entry,
    resolved: p.resolved,
    label:
      languageId === "csharp"
        ? p.entry.signatureLabel
        : languageId === "rust"
          ? rustLabels?.[idx]
          : undefined,
  }));
  if (unique.length === 0) {
    return {
      status: "not-found",
      message: `no callable symbol named '${spec.symbolSpec}' found in ${filePath}`,
    };
  }
  if (unique.length === 1) {
    return { status: "ok", target: unique[0].resolved };
  }
  const candidates = unique.map((t) => toCandidate(t.resolved.cursor, t.label, t.resolved.kind));
  const collisionCandidates = unique.map((t, idx) => ({
    ...candidates[idx],
    label: languageId === "csharp" ? formatCSharpQualifiedTargetLabel(t.entry) : t.resolved.symbol,
  }));
  const baseMessage = `multiple callable declarations match '${spec.symbolSpec}' in ${filePath}`;
  const message = hasSameFileAndLabelCollision(collisionCandidates)
    ? `${baseMessage}; re-run with <file>:<line>`
    : baseMessage;
  return {
    status: "ambiguous",
    candidates,
    message,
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
  | "reexport"
  | "import"
  | "macro"
  | "other";

export interface RelatedImplRef {
  name: string;
  startLine: number;
  endLine: number;
}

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
  /** Same-file Rust `impl` blocks targeting this `struct`/`enum`, when present. */
  relatedImpls?: RelatedImplRef[];
  /** True when synthesized from a Rust brace-delimited item-wrapper macro. */
  fromWrapperMacro?: boolean;
  /** Present when this Rust symbol is declared directly inside `impl Trait for Type`. */
  enclosingRustTraitImpl?: EnclosingRustTraitImpl;
}

export interface EnclosingRustBlock {
  kind: "impl" | "module";
  defLine0: number;
  effStartLine0: number;
  effEndLine0: number;
  rawName?: string;
}

export interface AmbiguousResolvedTarget {
  target: ResolvedSymbolTarget;
  enclosingRustBlocks?: readonly EnclosingRustBlock[];
}

export type SymbolResolveResult =
  | { status: "ok"; target: ResolvedSymbolTarget }
  | { status: "not-found"; message: string }
  | {
      status: "ambiguous";
      candidates: AmbiguousCandidate[];
      message: string;
      resolvedTargets?: AmbiguousResolvedTarget[];
    };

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
  if (languageId === "csharp") {
    return isCSharpUsingDirectiveLine(trimmed);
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

const TS_MULTILINE_IMPORT_OR_EXPORT_OPEN_RE =
  /^(?:export\s+(?:type\s+)?\{|import\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{)/;

/** Slice `line` to the statement containing `col0` by discarding everything up
 *  to and including the last `;` outside strings, comments, and Rust char
 *  literals before `col0`. Returns `line` unchanged when no `;` precedes `col0`. */
export function statementSliceAtCol(
  line: string | undefined,
  col0: number | undefined,
  languageId?: string,
): string | undefined {
  if (line === undefined || col0 === undefined || col0 <= 0) {
    return line;
  }
  const bound = Math.min(col0, line.length);
  let lastSemi = -1;
  let quote: string | undefined;
  for (let i = 0; i < bound; i++) {
    const ch = line[i];
    if (quote !== undefined) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") {
      break;
    }
    if (ch === "/" && line[i + 1] === "*") {
      const close = line.indexOf("*/", i + 2);
      if (close < 0) {
        break;
      }
      i = close + 1;
      continue;
    }
    if (ch === "'" && languageId === "rust") {
      const charMatch = RUST_CHAR_LITERAL_RE.exec(line.slice(i, i + 16));
      if (charMatch !== null) {
        i += charMatch[0].length - 1;
        continue;
      }
      // Rust lifetime / label tick (`'a`, `'static`): not a quoted literal.
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === ";") {
      lastSemi = i;
    }
  }
  return lastSemi >= 0 ? line.slice(lastSemi + 1) : line;
}

/** True when a symbol node sits on an import statement or inside a single- or
 *  multi-line TS/JS `import { ... }` / `export { ... }` / `export type { ... }` / `export *` clause. */
export function isImportOrReexportNode(
  lines: readonly string[],
  defLine0: number,
  startLine0: number,
  languageId?: string,
  defChar0?: number,
  startChar0?: number,
): boolean {
  const defSlice = statementSliceAtCol(lines[defLine0], defChar0, languageId);
  const startSlice = statementSliceAtCol(lines[startLine0], startChar0, languageId);
  if (isImportDeclarationLine(defSlice, languageId) || isImportDeclarationLine(startSlice, languageId)) {
    return true;
  }
  if (isTsLikeLanguage(languageId)) {
    const matchesOpener = (cleanedLine: string): boolean => {
      const tail = (statementSliceAtCol(cleanedLine, cleanedLine.length, languageId) ?? cleanedLine).trim();
      return TS_MULTILINE_IMPORT_OR_EXPORT_OPEN_RE.test(tail) && !tail.includes("}");
    };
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
          if (matchesOpener(beforeOpen)) {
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
        if (matchesOpener(prev)) {
          return true;
        }
        // Only interior specifier lines (never a closing `}`) may bridge upward,
        // preventing the scan from crossing a previously closed import/export block.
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
    if (/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:macro_rules\s*!(?:$|\s|[A-Za-z_])|macro\s)/.test(rustHead)) {
      return "macro";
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

function stripRawIdentPrefix(name: string, languageId: string | undefined): string {
  if (languageId === "rust" && name.startsWith("r#") && name.length > 2) {
    return name.slice(2);
  }
  if (languageId === "csharp" && name.startsWith("@") && name.length > 1) {
    return name.slice(1);
  }
  return name;
}

function skipRustRawStringOnLine(line: string, pos: number): number {
  const prev = pos > 0 ? line[pos - 1] : "";
  if (/[A-Za-z0-9_]/.test(prev)) {
    return -1;
  }
  let rIdx = pos;
  if ((line[pos] === "b" || line[pos] === "c") && line[pos + 1] === "r") {
    rIdx = pos + 1;
  }
  if (line[rIdx] !== "r") {
    return -1;
  }
  let k = rIdx + 1;
  while (k < line.length && line[k] === "#") {
    k += 1;
  }
  if (line[k] !== '"') {
    return -1;
  }
  const hashes = k - (rIdx + 1);
  const closeDelim = `"${"#".repeat(hashes)}`;
  const endIdx = line.indexOf(closeDelim, k + 1);
  return endIdx >= 0 ? endIdx + closeDelim.length : line.length;
}

function skipRustStringOnLine(line: string, pos: number): number {
  let j = pos + 1;
  while (j < line.length) {
    if (line[j] === "\\") {
      j += 2;
      continue;
    }
    if (line[j] === '"') {
      return j + 1;
    }
    j += 1;
  }
  return line.length;
}

function skipRustBlockCommentOnLine(line: string, pos: number): number {
  let depth = 1;
  let j = pos + 2;
  while (j < line.length && depth > 0) {
    if (line[j] === "/" && line[j + 1] === "*") {
      depth += 1;
      j += 2;
    } else if (line[j] === "*" && line[j + 1] === "/") {
      depth -= 1;
      j += 2;
    } else {
      j += 1;
    }
  }
  return j;
}

/** Offset-preserving single-line scrubber for identifier-token cursor anchoring.
 *  Replaces comments, string/char literals, Go struct tags, Rust attributes and
 *  `pub(...)` visibility specifiers, TS decorators, and leading C# attributes
 *  with spaces of identical length so every surviving code token retains its
 *  exact UTF-16 column index in `line`. */
function scrubLineForIdentMatch(line: string, languageId: string | undefined): string {
  const chars = line.split("");
  const blank = (from: number, to: number): void => {
    const end = Math.min(chars.length, to);
    for (let k = Math.max(0, from); k < end; k++) {
      chars[k] = " ";
    }
  };
  const isPython = languageId === "python";
  const isRust = languageId === "rust";
  const isCSharp = languageId === "csharp";
  const isGo = languageId === "go";
  const isTsLike = isTsLikeLanguage(languageId);

  let i = 0;
  let seenNonTrivia = false;
  while (i < line.length) {
    const ch = line[i];
    const next = i + 1 < line.length ? line[i + 1] : "";

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (isPython && ch === "#") {
      blank(i, line.length);
      break;
    }
    if (!isPython && ch === "/" && next === "/") {
      blank(i, line.length);
      break;
    }
    if (!isPython && ch === "/" && next === "*") {
      const end = isRust
        ? skipRustBlockCommentOnLine(line, i)
        : (() => {
            const close = line.indexOf("*/", i + 2);
            return close >= 0 ? close + 2 : line.length;
          })();
      blank(i, end);
      i = end;
      continue;
    }

    if (isCSharp) {
      const strEnd = skipCSharpStringOrChar(line, i);
      if (strEnd > i) {
        blank(i, strEnd);
        i = strEnd;
        seenNonTrivia = true;
        continue;
      }
      // Blank leading C# `[Attribute(...)]` blocks before the declaration modifiers.
      if (!seenNonTrivia && ch === "[") {
        let depth = 1;
        let j = i + 1;
        while (j < line.length && depth > 0) {
          if (line[j] === "/" && line[j + 1] === "/") {
            j = line.length;
            break;
          }
          if (line[j] === "/" && line[j + 1] === "*") {
            const close = line.indexOf("*/", j + 2);
            j = close >= 0 ? close + 2 : line.length;
            continue;
          }
          const sEnd = skipCSharpStringOrChar(line, j);
          if (sEnd > j) {
            j = sEnd;
            continue;
          }
          if (line[j] === "[") depth += 1;
          else if (line[j] === "]") depth -= 1;
          j += 1;
        }
        blank(i, j);
        i = j;
        continue;
      }
    }

    if (isRust) {
      // Outer/inner attributes `#[...]` / `#![...]` (tolerating whitespace after `#` / `!`,
      // raw strings `r#"..."#` / `br#"..."#` / `cr#"..."#`, regular strings, char/byte
      // literals `']'` / `b']'` without breaking lifetimes `'a`, and nested block comments).
      if (ch === "#") {
        let open = i + 1;
        while (open < line.length && /\s/.test(line[open])) {
          open += 1;
        }
        if (line[open] === "!") {
          open += 1;
          while (open < line.length && /\s/.test(line[open])) {
            open += 1;
          }
        }
        if (line[open] === "[") {
          let depth = 1;
          let j = open + 1;
          while (j < line.length && depth > 0) {
            const aCh = line[j];
            if (aCh === "/" && line[j + 1] === "/") {
              j = line.length;
              break;
            }
            if (aCh === "/" && line[j + 1] === "*") {
              j = skipRustBlockCommentOnLine(line, j);
              continue;
            }
            if (aCh === "r" || ((aCh === "b" || aCh === "c") && line[j + 1] === "r")) {
              const rawEnd = skipRustRawStringOnLine(line, j);
              if (rawEnd > j) {
                j = rawEnd;
                continue;
              }
            }
            if (aCh === "b" && line[j + 1] === "'" && (j === 0 || !/[A-Za-z0-9_]/.test(line[j - 1]))) {
              const byteLit = RUST_CHAR_LITERAL_RE.exec(line.slice(j + 1));
              if (byteLit !== null) {
                j += 1 + byteLit[0].length;
                continue;
              }
            }
            if (aCh === "'") {
              const charLit = RUST_CHAR_LITERAL_RE.exec(line.slice(j));
              if (charLit !== null) {
                j += charLit[0].length;
                continue;
              }
              j += 1;
              continue;
            }
            if (aCh === '"') {
              j = skipRustStringOnLine(line, j);
              continue;
            }
            if (aCh === "[") depth += 1;
            else if (aCh === "]") depth -= 1;
            j += 1;
          }
          blank(i, j);
          i = j;
          continue;
        }
      }
      // Rust raw strings (`r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`) —
      // never matches raw identifiers like `r#type` because `"` must follow `#*`.
      if (ch === "r" || ((ch === "b" || ch === "c") && next === "r")) {
        const rawEnd = skipRustRawStringOnLine(line, i);
        if (rawEnd > i) {
          blank(i, rawEnd);
          i = rawEnd;
          seenNonTrivia = true;
          continue;
        }
      }
      // Rust `pub(...)` visibility specifiers: blank the parenthesized path so
      // `super`/`crate`/module segments inside `pub(in crate::count)` cannot
      // hijack identifier anchoring for a field named `count` or `r#super`.
      if (
        ch === "p" &&
        line.startsWith("pub", i) &&
        (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1])) &&
        !/[A-Za-z0-9_]/.test(line[i + 3] ?? "")
      ) {
        let j = i + 3;
        while (j < line.length && /\s/.test(line[j])) {
          j += 1;
        }
        if (line[j] === "(") {
          let depth = 1;
          let k = j + 1;
          while (k < line.length && depth > 0) {
            if (line[k] === "/" && line[k + 1] === "*") {
              k = skipRustBlockCommentOnLine(line, k);
              continue;
            }
            if (line[k] === "(") depth += 1;
            else if (line[k] === ")") depth -= 1;
            k += 1;
          }
          blank(i, k);
          i = k;
          seenNonTrivia = true;
          continue;
        }
      }
      if (ch === "b" && next === "'" && (i === 0 || !/[A-Za-z0-9_]/.test(line[i - 1]))) {
        const byteLit = RUST_CHAR_LITERAL_RE.exec(line.slice(i + 1));
        if (byteLit !== null) {
          blank(i, i + 1 + byteLit[0].length);
          i += 1 + byteLit[0].length;
          seenNonTrivia = true;
          continue;
        }
      }
      if (ch === "'") {
        const charLit = RUST_CHAR_LITERAL_RE.exec(line.slice(i));
        if (charLit !== null) {
          blank(i, i + charLit[0].length);
          i += charLit[0].length;
          seenNonTrivia = true;
          continue;
        }
      }
    }

    if (isTsLike && !seenNonTrivia && ch === "@") {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$.]/.test(line[j])) {
        j += 1;
      }
      if (line[j] === "(") {
        let depth = 1;
        j += 1;
        while (j < line.length && depth > 0) {
          if (line[j] === '"' || line[j] === "'" || line[j] === "`") {
            j = skipJsString(line, j);
            continue;
          }
          if (line[j] === "(") depth += 1;
          else if (line[j] === ")") depth -= 1;
          j += 1;
        }
      }
      blank(i, j);
      i = j;
      continue;
    }

    if (ch === '"' || (!isRust && ch === "'") || ((isGo || isTsLike) && ch === "`")) {
      const quote = ch;
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\" && !(isGo && quote === "`")) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      blank(i, j);
      i = j;
      seenNonTrivia = true;
      continue;
    }

    seenNonTrivia = true;
    i += 1;
  }
  return chars.join("");
}

interface CsDeclToken {
  kind: "ident" | "punct";
  bare: string;
  col: number;
  escaped: boolean;
}

const CS_DECL_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "static",
  "readonly",
  "const",
  "volatile",
  "event",
  "new",
  "virtual",
  "override",
  "abstract",
  "sealed",
  "extern",
  "unsafe",
  "async",
  "partial",
  "required",
  "ref",
  "scoped",
  "file",
  "fixed",
]);

const CS_STMT_KEYWORDS = new Set([
  "return",
  "throw",
  "if",
  "else",
  "for",
  "foreach",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "goto",
  "try",
  "catch",
  "finally",
  "using",
  "lock",
  "yield",
  "await",
  "checked",
  "unchecked",
]);

const CS_NON_MEMBER_NAMES = new Set([
  "operator",
  "implicit",
  "explicit",
  "this",
  "base",
  "get",
  "set",
  "init",
  "add",
  "remove",
  "where",
]);

function lexCSharpScrubbedLine(scrubbed: string): CsDeclToken[] {
  const tokens: CsDeclToken[] = [];
  let i = 0;
  const n = scrubbed.length;
  while (i < n) {
    const ch = scrubbed[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "@" && i + 1 < n && /[A-Za-z_]/.test(scrubbed[i + 1])) {
      const start = i + 1;
      let end = start + 1;
      while (end < n && /[A-Za-z0-9_]/.test(scrubbed[end])) {
        end += 1;
      }
      tokens.push({ kind: "ident", bare: scrubbed.slice(start, end), col: start, escaped: true });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < n && /[A-Za-z0-9_]/.test(scrubbed[end])) {
        end += 1;
      }
      tokens.push({ kind: "ident", bare: scrubbed.slice(i, end), col: i, escaped: false });
      i = end;
      continue;
    }
    if ((ch === "=" && scrubbed[i + 1] === ">") || (ch === ":" && scrubbed[i + 1] === ":")) {
      tokens.push({ kind: "punct", bare: scrubbed.slice(i, i + 2), col: i, escaped: false });
      i += 2;
      continue;
    }
    tokens.push({ kind: "punct", bare: ch, col: i, escaped: false });
    i += 1;
  }
  return tokens;
}

function isCsDeclPunct(tok: CsDeclToken | undefined, text: string): boolean {
  return tok !== undefined && tok.kind === "punct" && tok.bare === text;
}

function skipBalancedCsDeclTokens(tokens: readonly CsDeclToken[], start: number, open: string, close: string): number {
  if (!isCsDeclPunct(tokens[start], open)) {
    return -1;
  }
  let depth = 1;
  let i = start + 1;
  while (i < tokens.length && depth > 0) {
    const t = tokens[i];
    if (t.kind === "punct") {
      if (open === "<" && t.bare === "(") {
        const next = skipBalancedCsDeclTokens(tokens, i, "(", ")");
        if (next < 0) return -1;
        i = next;
        continue;
      }
      if (open === "<" && t.bare === "[") {
        const next = skipBalancedCsDeclTokens(tokens, i, "[", "]");
        if (next < 0) return -1;
        i = next;
        continue;
      }
      if (t.bare === open) depth += 1;
      else if (t.bare === close) depth -= 1;
    }
    i += 1;
  }
  return depth === 0 ? i : -1;
}

function skipCSharpTypeExpr(tokens: readonly CsDeclToken[], start: number): number {
  let i = start;
  const first = tokens[i];
  if (first === undefined) {
    return -1;
  }
  if (isCsDeclPunct(first, "(")) {
    const next = skipBalancedCsDeclTokens(tokens, i, "(", ")");
    if (next < 0) {
      return -1;
    }
    i = next;
  } else if (first.kind === "ident") {
    i += 1;
    if (isCsDeclPunct(tokens[i], "::")) {
      i += 1;
      if (tokens[i]?.kind !== "ident") {
        return -1;
      }
      i += 1;
    }
    if (isCsDeclPunct(tokens[i], "<")) {
      const next = skipBalancedCsDeclTokens(tokens, i, "<", ">");
      if (next < 0) {
        return -1;
      }
      i = next;
    }
    while (isCsDeclPunct(tokens[i], ".")) {
      i += 1;
      if (tokens[i]?.kind !== "ident") {
        return -1;
      }
      i += 1;
      if (isCsDeclPunct(tokens[i], "<")) {
        const next = skipBalancedCsDeclTokens(tokens, i, "<", ">");
        if (next < 0) {
          return -1;
        }
        i = next;
      }
    }
  } else {
    return -1;
  }
  // Consume nullable `?`, pointer `*`, and array rank `[...]` suffixes.
  for (;;) {
    if (isCsDeclPunct(tokens[i], "?") || isCsDeclPunct(tokens[i], "*")) {
      i += 1;
    } else if (isCsDeclPunct(tokens[i], "[")) {
      const next = skipBalancedCsDeclTokens(tokens, i, "[", "]");
      if (next < 0) {
        return -1;
      }
      i = next;
    } else {
      break;
    }
  }
  return i;
}

function isValidCSharpDeclaredName(tok: CsDeclToken | undefined): tok is CsDeclToken {
  if (tok === undefined || tok.kind !== "ident") {
    return false;
  }
  if (tok.escaped) {
    return true;
  }
  return !DECL_NOISE_KEYWORDS.has(tok.bare) && !CS_NON_MEMBER_NAMES.has(tok.bare);
}

/** Extract declared C# type/member/enum-member identifier(s) and their exact
 *  0-based UTF-16 column from an already-scrubbed single line, skipping
 *  modifiers (`static`, `const`, `event`, `readonly`, `volatile`, `ref`, etc.)
 *  and full generic/nullable/array/tuple type expressions so type names and
 *  type arguments can never hijack member anchoring. */
function extractCSharpDeclIdents(scrubbed: string): Array<{ name: string; column: number }> {
  const tokens = lexCSharpScrubbedLine(scrubbed);
  if (tokens.length === 0) {
    return [];
  }
  let i = 0;
  let sawNew = false;
  let sawModifier = false;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.kind !== "ident" || tok.escaped || !CS_DECL_MODIFIERS.has(tok.bare)) {
      break;
    }
    if (tok.bare === "fixed" && isCsDeclPunct(tokens[i + 1], "(")) {
      return [];
    }
    if (tok.bare === "new") {
      sawNew = true;
    }
    sawModifier = true;
    i += 1;
  }

  const head = tokens[i];
  if (head === undefined) {
    return [];
  }
  if (head.kind === "ident" && !head.escaped) {
    if (CS_STMT_KEYWORDS.has(head.bare)) {
      return [];
    }
    if (head.bare === "namespace") {
      const segs: Array<{ name: string; column: number }> = [];
      let k = i + 1;
      while (tokens[k]?.kind === "ident") {
        segs.push({ name: tokens[k].bare, column: tokens[k].col });
        k += 1;
        if (!isCsDeclPunct(tokens[k], ".")) {
          break;
        }
        k += 1;
      }
      return segs.reverse();
    }
    if (head.bare === "class" || head.bare === "struct" || head.bare === "interface" || head.bare === "enum") {
      const nameTok = tokens[i + 1];
      return nameTok?.kind === "ident" ? [{ name: nameTok.bare, column: nameTok.col }] : [];
    }
    if (head.bare === "record") {
      let nameIdx = i + 1;
      if (
        tokens[nameIdx]?.kind === "ident" &&
        !tokens[nameIdx].escaped &&
        (tokens[nameIdx].bare === "class" || tokens[nameIdx].bare === "struct")
      ) {
        nameIdx += 1;
      }
      const nameTok = tokens[nameIdx];
      return nameTok?.kind === "ident" ? [{ name: nameTok.bare, column: nameTok.col }] : [];
    }
    if (head.bare === "delegate") {
      const afterRet = skipCSharpTypeExpr(tokens, i + 1);
      if (afterRet < 0) {
        return [];
      }
      const nameTok = tokens[afterRet];
      return isValidCSharpDeclaredName(nameTok) ? [{ name: nameTok.bare, column: nameTok.col }] : [];
    }
  }

  // Finalizer: `~ClassName()`
  if (isCsDeclPunct(head, "~") && tokens[i + 1]?.kind === "ident" && isCsDeclPunct(tokens[i + 2], "(")) {
    return [{ name: tokens[i + 1].bare, column: tokens[i + 1].col }];
  }

  const afterType = skipCSharpTypeExpr(tokens, i);
  if (afterType < 0) {
    return [];
  }

  // Member with leading `<TypeExpr>` (fields, constants, properties, events, methods,
  // explicit interface implementations, multi-declarator fields).
  if (tokens[afterType]?.kind === "ident") {
    const out: Array<{ name: string; column: number }> = [];
    let k = afterType;
    // Skip optional explicit interface qualifier chain `IFoo<T>.Bar` to reach leaf name.
    while (tokens[k]?.kind === "ident") {
      let probe = k + 1;
      if (isCsDeclPunct(tokens[probe], "<")) {
        const afterG = skipBalancedCsDeclTokens(tokens, probe, "<", ">");
        if (afterG < 0) {
          break;
        }
        probe = afterG;
      }
      if (isCsDeclPunct(tokens[probe], ".") && tokens[probe + 1]?.kind === "ident") {
        k = probe + 1;
        continue;
      }
      break;
    }
    const nameTok = tokens[k];
    if (!isValidCSharpDeclaredName(nameTok)) {
      return [];
    }
    let afterName = k + 1;
    if (isCsDeclPunct(tokens[afterName], "<")) {
      const afterG = skipBalancedCsDeclTokens(tokens, afterName, "<", ">");
      if (afterG >= 0) {
        afterName = afterG;
      }
    }
    const nextTok = tokens[afterName];
    const validFollower =
      nextTok === undefined ||
      isCsDeclPunct(nextTok, "(") ||
      isCsDeclPunct(nextTok, "{") ||
      isCsDeclPunct(nextTok, "=>") ||
      isCsDeclPunct(nextTok, "=") ||
      isCsDeclPunct(nextTok, ";") ||
      isCsDeclPunct(nextTok, ",");
    if (!validFollower) {
      return [];
    }
    out.push({ name: nameTok.bare, column: nameTok.col });

    // Multi-declarator fields (`public Order A = null, Order = null;`).
    if (isCsDeclPunct(nextTok, "=") || isCsDeclPunct(nextTok, ",")) {
      let p = afterName;
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      while (p < tokens.length) {
        const t = tokens[p];
        if (t.kind === "punct") {
          if (t.bare === "(") paren += 1;
          else if (t.bare === ")" && paren > 0) paren -= 1;
          else if (t.bare === "[") bracket += 1;
          else if (t.bare === "]" && bracket > 0) bracket -= 1;
          else if (t.bare === "{") brace += 1;
          else if (t.bare === "}" && brace > 0) brace -= 1;
          else if (paren === 0 && bracket === 0 && brace === 0) {
            if (t.bare === "<") {
              const afterAngle = skipBalancedCsDeclTokens(tokens, p, "<", ">");
              const nextAfter = afterAngle >= 0 ? tokens[afterAngle] : undefined;
              if (
                afterAngle > p &&
                !tokens.slice(p + 1, afterAngle - 1).some((tok) => isCsDeclPunct(tok, ";") || isCsDeclPunct(tok, "=")) &&
                (nextAfter === undefined ||
                  isCsDeclPunct(nextAfter, "(") ||
                  isCsDeclPunct(nextAfter, "{") ||
                  isCsDeclPunct(nextAfter, ".") ||
                  isCsDeclPunct(nextAfter, "[") ||
                  isCsDeclPunct(nextAfter, ",") ||
                  isCsDeclPunct(nextAfter, ";") ||
                  isCsDeclPunct(nextAfter, "?"))
              ) {
                p = afterAngle;
                continue;
              }
            }
            if (t.bare === ";") {
              break;
            }
            if (t.bare === ",") {
              const cand = tokens[p + 1];
              const afterCand = tokens[p + 2];
              const candFollow =
                afterCand === undefined ||
                isCsDeclPunct(afterCand, "=") ||
                isCsDeclPunct(afterCand, ",") ||
                isCsDeclPunct(afterCand, ";");
              if (isValidCSharpDeclaredName(cand) && candFollow) {
                out.push({ name: cand.bare, column: cand.col });
              }
            }
          }
        }
        p += 1;
      }
    }
    return out;
  }

  // Constructor (`public Order(Order other)`) or enum member (`Order = 1,` / `Order,`).
  if (afterType === i + 1 && isValidCSharpDeclaredName(head)) {
    const nextTok = tokens[afterType];
    if (!sawNew && isCsDeclPunct(nextTok, "(")) {
      return [{ name: head.bare, column: head.col }];
    }
    if (
      !sawModifier &&
      (nextTok === undefined ||
        isCsDeclPunct(nextTok, "=") ||
        isCsDeclPunct(nextTok, ",") ||
        isCsDeclPunct(nextTok, "}"))
    ) {
      return [{ name: head.bare, column: head.col }];
    }
  }
  return [];
}

function skipBalancedTsAngles(scrubbed: string, openIdx: number): number {
  if (scrubbed[openIdx] !== "<") {
    return -1;
  }
  let depth = 1;
  let i = openIdx + 1;
  while (i < scrubbed.length && depth > 0) {
    const ch = scrubbed[i];
    if (ch === "=" && scrubbed[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      depth -= 1;
    }
    i += 1;
  }
  return depth === 0 ? i : -1;
}

const TS_MEMBER_HEAD_RE =
  /^\s*(?:(?:export|default|declare|public|private|protected|static|readonly|override|abstract|accessor|async|get|set)\s+)*#?([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:[?!]\s*)?/d;

function extractTsMemberIdent(scrubbed: string): { name: string; column: number } | undefined {
  const m = TS_MEMBER_HEAD_RE.exec(scrubbed);
  if (m === null || m.indices?.[1] === undefined || DECL_NOISE_KEYWORDS.has(m[1])) {
    return undefined;
  }
  let restIdx = m[0].length;
  if (scrubbed[restIdx] === "<") {
    const afterAngles = skipBalancedTsAngles(scrubbed, restIdx);
    if (afterAngles < 0) {
      return undefined;
    }
    restIdx = afterAngles;
    while (restIdx < scrubbed.length && /\s/.test(scrubbed[restIdx])) {
      restIdx += 1;
    }
    if (restIdx < scrubbed.length && scrubbed[restIdx] !== "(") {
      return undefined;
    }
    return { name: m[1], column: m.indices[1][0] };
  }
  if (/^(?::(?!:)|=(?!=)|\(|\{|;|,|$)/.test(scrubbed.slice(restIdx))) {
    return { name: m[1], column: m.indices[1][0] };
  }
  return undefined;
}

function buildIdentAnchorRegexes(name: string, languageId: string | undefined): RegExp[] {
  const bare = stripRawIdentPrefix(name, languageId);
  if (bare.length === 0) {
    return [];
  }
  const escaped = escapeRegex(bare);
  const prefix = languageId === "rust" ? "(?:r#)?" : languageId === "csharp" ? "@?" : "";
  const regexes: RegExp[] = [];
  if (languageId === "rust") {
    regexes.push(
      new RegExp(
        `^\\s*(?:(?:pub|default|const|unsafe|async|extern|auto)\\s+)*(?:fn|struct|enum|trait|type|union|mod)\\s+${prefix}(${escaped})(?![A-Za-z0-9_$])`,
        "d",
      ),
      new RegExp(
        `^\\s*(?:(?:pub|default|unsafe|extern)\\s+)*(?:const\\s+(?!fn\\b|unsafe\\b|extern\\b|trait\\b)|(?:static|let)\\s+(?:mut\\s+)?)${prefix}(${escaped})(?![A-Za-z0-9_$])`,
        "d",
      ),
    );
  } else if (languageId === "go") {
    regexes.push(
      new RegExp(
        `^\\s*(?:func(?:\\s*\\([^)]*\\)\\s*|\\s+)|(?:type|const|var)\\s+)(${escaped})(?![A-Za-z0-9_$])`,
        "d",
      ),
      new RegExp(`^\\s*(${escaped})(?![A-Za-z0-9_$])`, "d"),
    );
  } else if (isTsLikeLanguage(languageId)) {
    regexes.push(
      new RegExp(
        `^\\s*(?:(?:export|default|declare|abstract|async)\\s+)*(?:function(?:\\s*\\*\\s*|\\s+)|(?:const\\s+)?enum\\s+|(?:class|interface|type|namespace)\\s+|const\\s+(?!enum\\b)|(?:let|var)\\s+)(${escaped})(?![A-Za-z0-9_$])`,
        "d",
      ),
    );
  } else if (languageId === "python") {
    regexes.push(new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+(${escaped})(?![A-Za-z0-9_$])`, "d"));
  } else if (languageId !== "csharp") {
    regexes.push(
      new RegExp(
        `(?:\\bfunc(?:\\s*\\([^)]*\\)\\s*|\\s+)|\\b(?:fn|def|class|struct|enum|trait|interface|type|mod|const|let|var|record(?:\\s+(?:class|struct))?|namespace)\\s+|\\bfunction(?:\\s*\\*\\s*|\\s+))${prefix}(${escaped})(?![A-Za-z0-9_$])`,
        "d",
      ),
    );
  }
  const memberDeclRe = new RegExp(
    `(?<![A-Za-z0-9_$])${prefix}(${escaped})(?![A-Za-z0-9_$])\\s*(?:[?!]\\s*)?(?::(?!:)|=(?!=)|;|,|\\{|\\(|=>)`,
    "d",
  );
  const callishRe = new RegExp(
    `(?<![A-Za-z0-9_$])${prefix}(${escaped})\\s*(?:<[^>]*>|\\[[^\\]]*\\])?\\s*\\(`,
    "d",
  );
  const wordRe = new RegExp(`(?<![A-Za-z0-9_$])${prefix}(${escaped})(?![A-Za-z0-9_$])`, "d");
  regexes.push(memberDeclRe, callishRe, wordRe);
  return regexes;
}

/** Locate the 0-based UTF-16 column of identifier token `name` inside `line`,
 *  skipping comments, strings, Rust `#[...]` / `pub(...)`, Go struct tags,
 *  and C# `[...]` attributes so `textDocument/references` never lands on col 0
 *  or a visibility modifier. For Rust `r#ident` and C# `@ident`, lands directly
 *  on the identifier body characters. */
export function anchorIdentifierColumn(
  line: string,
  name: string,
  languageId: string | undefined,
): number | undefined {
  const bare = stripRawIdentPrefix(name, languageId);
  if (bare.length === 0) {
    return undefined;
  }
  const scrubbed = scrubLineForIdentMatch(line, languageId);
  if (languageId === "csharp") {
    const declHit = extractCSharpDeclIdents(scrubbed).find((d) => d.name === bare);
    if (declHit !== undefined) {
      return declHit.column;
    }
  } else if (isTsLikeLanguage(languageId)) {
    const memberHit = extractTsMemberIdent(scrubbed);
    if (memberHit !== undefined && memberHit.name === bare) {
      return memberHit.column;
    }
  }
  const regexes = buildIdentAnchorRegexes(name, languageId);
  for (const re of regexes) {
    const m = re.exec(scrubbed);
    const col = m?.indices?.[1]?.[0];
    if (col !== undefined && col >= 0) {
      return col;
    }
  }
  return undefined;
}

const DECL_NOISE_KEYWORDS = new Set([
  "pub",
  "public",
  "private",
  "protected",
  "internal",
  "readonly",
  "static",
  "const",
  "let",
  "var",
  "mut",
  "async",
  "unsafe",
  "extern",
  "export",
  "default",
  "declare",
  "abstract",
  "override",
  "virtual",
  "sealed",
  "partial",
  "new",
  "required",
  "volatile",
  "ref",
  "event",
  "delegate",
  "scoped",
  "file",
  "fixed",
  "fn",
  "func",
  "def",
  "function",
  "class",
  "struct",
  "enum",
  "trait",
  "interface",
  "type",
  "union",
  "mod",
  "impl",
  "record",
  "return",
  "if",
  "else",
  "for",
  "foreach",
  "while",
  "do",
  "match",
  "switch",
  "case",
  "break",
  "continue",
  "goto",
  "pass",
  "yield",
  "await",
  "raise",
  "throw",
  "try",
  "catch",
  "finally",
  "lock",
  "import",
  "from",
  "use",
  "using",
  "package",
  "namespace",
  "self",
  "this",
  "super",
  "base",
  "operator",
  "implicit",
  "explicit",
]);

/** Extract the declared identifier token and 0-based column from a single
 *  declaration line when a server omits a field/attribute/variant from
 *  `documentSymbol` during `<file>:<line>` lookup. */
export function extractDeclaredIdentifierOnLine(
  line: string,
  languageId: string | undefined,
): { name: string; column: number } | undefined {
  const scrubbed = scrubLineForIdentMatch(line, languageId);
  const trimmed = scrubbed.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (languageId === "csharp") {
    return extractCSharpDeclIdents(scrubbed)[0];
  }

  if (languageId === "rust") {
    const rsItemDecl =
      /^\s*(?:(?:pub|default|const|unsafe|async|extern|auto)\s+)*(?:fn|struct|enum|trait|type|union|mod)\s+(r#)?([A-Za-z_][A-Za-z0-9_]*)/d.exec(
        scrubbed,
      );
    if (
      rsItemDecl !== null &&
      rsItemDecl.indices?.[2] !== undefined &&
      (rsItemDecl[1] === "r#" || !DECL_NOISE_KEYWORDS.has(rsItemDecl[2]))
    ) {
      return { name: rsItemDecl[2], column: rsItemDecl.indices[2][0] };
    }
    const rsValueDecl =
      /^\s*(?:(?:pub|default|unsafe|extern)\s+)*(?:const\s+(?!fn\b|unsafe\b|extern\b|trait\b)|(?:static|let)\s+(?:mut\s+)?)(r#)?([A-Za-z_][A-Za-z0-9_]*)/d.exec(
        scrubbed,
      );
    if (
      rsValueDecl !== null &&
      rsValueDecl.indices?.[2] !== undefined &&
      (rsValueDecl[1] === "r#" || !DECL_NOISE_KEYWORDS.has(rsValueDecl[2]))
    ) {
      return { name: rsValueDecl[2], column: rsValueDecl.indices[2][0] };
    }
    const rsMember =
      /^\s*(?:pub\s+)?(r#)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::(?!:)|,|=(?!=)|\(|\{|$)/d.exec(scrubbed);
    if (
      rsMember !== null &&
      rsMember.indices?.[2] !== undefined &&
      (rsMember[1] === "r#" || !DECL_NOISE_KEYWORDS.has(rsMember[2]))
    ) {
      return { name: rsMember[2], column: rsMember.indices[2][0] };
    }
    return undefined;
  }

  if (isTsLikeLanguage(languageId)) {
    const tsDecl =
      /^\s*(?:(?:export|default|declare|abstract|async)\s+)*(?:function(?:\s*\*\s*|\s+)|(?:const\s+)?enum\s+|(?:class|interface|type|namespace)\s+|const\s+(?!enum\b)|(?:let|var)\s+)([A-Za-z_$][A-Za-z0-9_$]*)/d.exec(
        scrubbed,
      );
    if (tsDecl !== null && tsDecl.indices?.[1] !== undefined && !DECL_NOISE_KEYWORDS.has(tsDecl[1])) {
      return { name: tsDecl[1], column: tsDecl.indices[1][0] };
    }
    return extractTsMemberIdent(scrubbed);
  }

  if (languageId === "go") {
    const goDecl =
      /^\s*(?:func(?:\s*\([^)]*\)\s*|\s+)|(?:type|const|var)\s+)([A-Za-z_][A-Za-z0-9_]*)/d.exec(scrubbed);
    if (goDecl !== null && goDecl.indices?.[1] !== undefined && !DECL_NOISE_KEYWORDS.has(goDecl[1])) {
      return { name: goDecl[1], column: goDecl.indices[1][0] };
    }
    // Pointer-embedded struct field (`\t*Inner`, `\t*pkg.Inner`, `\t*Inner[T]`).
    const goPtrEmbed = /^\s*\*(?:[A-Za-z_][A-Za-z0-9_]*\.)*([A-Za-z_][A-Za-z0-9_]*)\b/d.exec(scrubbed);
    if (goPtrEmbed !== null && goPtrEmbed.indices?.[1] !== undefined && !DECL_NOISE_KEYWORDS.has(goPtrEmbed[1])) {
      return { name: goPtrEmbed[1], column: goPtrEmbed.indices[1][0] };
    }
    // Package-qualified value-embedded struct field (`\tpkg.Inner`, `\tpkg.Inner[T]`).
    const goQualEmbed = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[|$)/d.exec(scrubbed);
    if (goQualEmbed !== null && goQualEmbed.indices?.[1] !== undefined && !DECL_NOISE_KEYWORDS.has(goQualEmbed[1])) {
      return { name: goQualEmbed[1], column: goQualEmbed.indices[1][0] };
    }
    const goField = /^\s*([A-Za-z_][A-Za-z0-9_]*)\b/d.exec(scrubbed);
    if (goField !== null && goField.indices?.[1] !== undefined && !DECL_NOISE_KEYWORDS.has(goField[1])) {
      return { name: goField[1], column: goField.indices[1][0] };
    }
    return undefined;
  }

  if (languageId === "python") {
    const pyDecl = /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/d.exec(scrubbed);
    if (pyDecl !== null && pyDecl.indices?.[1] !== undefined && !DECL_NOISE_KEYWORDS.has(pyDecl[1])) {
      return { name: pyDecl[1], column: pyDecl.indices[1][0] };
    }
    const pyAttr = /^\s*(?:self\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=(?!=))/d.exec(scrubbed);
    if (pyAttr !== null && pyAttr.indices?.[1] !== undefined && !DECL_NOISE_KEYWORDS.has(pyAttr[1])) {
      return { name: pyAttr[1], column: pyAttr.indices[1][0] };
    }
    return undefined;
  }

  const fallbackKw =
    /(?:\bfunc(?:\s*\([^)]*\)\s*|\s+)|\b(?:fn|def|class|struct|enum|trait|interface|type|mod|const|let|var)\s+|\bfunction(?:\s*\*\s*|\s+))([A-Za-z_$][A-Za-z0-9_$]*)/d.exec(
      scrubbed,
    );
  if (fallbackKw !== null && fallbackKw.indices?.[1] !== undefined && !DECL_NOISE_KEYWORDS.has(fallbackKw[1])) {
    return { name: fallbackKw[1], column: fallbackKw.indices[1][0] };
  }
  return undefined;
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
    preserveSelectionRange?: boolean;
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
    if (entry.preserveSelectionRange === true) {
      return { uri, line: sel.start.line, character: sel.start.character };
    }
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
  const bare = stripRawIdentPrefix(entry.bareName, languageId);
  if (bare.length > 0) {
    const scrubbedLines: string[] = [];
    for (let l = headLine; l <= scanEnd; l++) {
      scrubbedLines.push(scrubLineForIdentMatch(lines[l], languageId));
    }
    if (languageId === "csharp") {
      for (let offset = 0; offset < scrubbedLines.length; offset++) {
        const declHit = extractCSharpDeclIdents(scrubbedLines[offset]).find((d) => d.name === bare);
        if (declHit !== undefined) {
          return { uri, line: headLine + offset, character: declHit.column };
        }
      }
    }
    const regexes = buildIdentAnchorRegexes(entry.bareName, languageId);
    for (const re of regexes) {
      for (let offset = 0; offset < scrubbedLines.length; offset++) {
        const m = re.exec(scrubbedLines[offset]);
        const col = m?.indices?.[1]?.[0];
        if (col !== undefined && col >= 0) {
          return { uri, line: headLine + offset, character: col };
        }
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
  typeParams?: string;
  typeArity?: number;
  paramList?: string;
  signatureLabel?: string;
  primaryContainers: string[];
  containerAliasLayers: string[][];
  range: RawRange;
  effStartLine0: number;
  effEndLine0: number;
  selectionRange?: RawRange;
  lspKind: number;
  outlineKind: OutlineSymbolKind;
  parentKind?: OutlineSymbolKind;
  isCallable: boolean;
  insideCallable: boolean;
  depth: number;
  cursor: SourceCursor;
  defLine0: number;
  enclosingRustBlocks: EnclosingRustBlock[];
  fromWrapperMacro?: boolean;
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
  ancestorRustBlocks: readonly EnclosingRustBlock[] = [],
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
      detail?: unknown;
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
    // Unwrap C# `SymbolKind.Namespace` (3) transparently so top-level types and
    // nested declarations address identically to `c80 outline`.
    if (languageId === "csharp" && isCSharpNamespaceKind(obj.kind, kindScheme)) {
      if (Array.isArray(obj.children) && obj.children.length > 0) {
        flattenAnySymbols(
          obj.children,
          uri,
          lines,
          kindScheme,
          languageId,
          parentKind,
          insideCallable,
          depth,
          ancestorPrimary,
          ancestorAliases,
          out,
        );
      }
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

    const isRustImplName = languageId === "rust" && /^(?:(?:default|unsafe)\s+)*impl\b/.test(obj.name.trim());
    const csParsed =
      languageId === "csharp"
        ? parseCSharpDocSymbolWithSource(
            obj.name,
            typeof obj.detail === "string" ? obj.detail : undefined,
            obj.kind,
            kindScheme,
            range,
            selectionRange,
            lines,
          )
        : undefined;
    const { bareName, receiver } =
      csParsed !== undefined
        ? { bareName: csParsed.bareName, receiver: undefined }
        : isRustImplName
          ? { bareName: obj.name.trim(), receiver: undefined }
          : splitReceiverMethodName(obj.name);
    const entryPrimary = [...ownPrimary];
    const entryAliases = ownAliases.map((layer) => [...layer]);
    if (receiver !== undefined && receiver.length > 0) {
      entryPrimary.push(receiver);
      entryAliases.push([receiver, `(*${receiver})`, `(${receiver})`]);
    }

    const preserveSelectionRange = languageId === "csharp" && isCSharpOperatorKind(obj.kind, kindScheme);
    const cursor = narrowAnySymbolCursor(
      uri,
      {
        rawName: obj.name,
        bareName,
        range,
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        ...(preserveSelectionRange ? { preserveSelectionRange: true } : {}),
      },
      lines,
      languageId,
    );
    const maxLineIdx = Math.max(0, lines.length - 1);
    const clampedStart = effectiveRangeStartLine0(range, lines, languageId, effEndLine0);
    const clampedEnd = Math.min(maxLineIdx, Math.max(clampedStart, effEndLine0));
    const defLine0 = Math.min(clampedEnd, Math.max(clampedStart, cursor.line));

    const defChar0 = cursor.line === defLine0 ? cursor.character : undefined;
    const startChar0 = range.start.line === clampedStart ? range.start.character : undefined;
    if (isImportOrReexportNode(lines, defLine0, clampedStart, languageId, defChar0, startChar0)) {
      continue;
    }

    const headLineRaw = lines[defLine0] ?? "";
    const rangeEndChar = range.end.line === defLine0 ? range.end.character : undefined;
    let effStartLine0 = clampedStart;
    let headLineOverride: string | undefined;
    if (
      languageId === "csharp" &&
      isCSharpDeclaratorKind(obj.kind, kindScheme) &&
      range.start.line === defLine0
    ) {
      const ctx = resolveCSharpDeclaratorContextInLines(lines, defLine0, range.start.character, rangeEndChar);
      if (ctx.isInlineChild) {
        headLineOverride = ctx.headLine;
      } else {
        effStartLine0 = Math.min(clampedStart, ctx.declStartLine0);
        if (ctx.declStartLine0 < defLine0) {
          headLineOverride = ctx.fullHeader;
        }
      }
    } else {
      const rawIsInlineChild =
        parentKind !== undefined &&
        clampedStart === clampedEnd &&
        range.start.line === defLine0 &&
        headLineRaw.slice(0, range.start.character).trim().length > 0;
      if (rawIsInlineChild) {
        headLineOverride = headLineRaw.slice(range.start.character, rangeEndChar);
      }
    }

    const outlineKind = mapOutlineSymbolKind({
      lspKind: obj.kind,
      kindScheme,
      rawName: obj.name,
      bareName,
      lines,
      defLine0,
      rangeStartLine0: effStartLine0,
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
        ...(csParsed?.typeParams !== undefined ? { typeParams: csParsed.typeParams } : {}),
        ...(csParsed !== undefined ? { typeArity: csharpTypeParamArity(csParsed.typeParams) } : {}),
        ...(csParsed?.paramList !== undefined ? { paramList: csParsed.paramList } : {}),
        ...(csParsed !== undefined ? { signatureLabel: csParsed.signatureLabel } : {}),
        primaryContainers: entryPrimary,
        containerAliasLayers: entryAliases,
        range,
        effStartLine0,
        effEndLine0: clampedEnd,
        ...(selectionRange !== undefined ? { selectionRange } : {}),
        lspKind: obj.kind,
        outlineKind,
        ...(parentKind !== undefined ? { parentKind } : {}),
        isCallable,
        insideCallable,
        depth,
        cursor: { uri: cursor.uri, line: defLine0, character: cursor.character },
        defLine0,
        enclosingRustBlocks: [...ancestorRustBlocks],
      });
    }

    if (Array.isArray(obj.children) && obj.children.length > 0) {
      const parsed = containerAliasesFor(obj.name);
      const nextRustBlocks =
        languageId === "rust" && (outlineKind === "impl" || outlineKind === "module")
          ? [
              ...ancestorRustBlocks,
              {
                kind: outlineKind,
                defLine0,
                effStartLine0,
                effEndLine0: clampedEnd,
                rawName: obj.name.trim(),
              },
            ]
          : ancestorRustBlocks;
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
        nextRustBlocks,
      );
    }
  }
  return out;
}

function formatRustImplDisplayName(entry: FlattenedAnySymbol, lines?: readonly string[]): string {
  const diskHeader =
    lines !== undefined
      ? extractRustImplDiskHeader(lines, entry.defLine0, entry.effStartLine0, entry.effEndLine0)
      : undefined;
  const base = diskHeader ?? entry.rawName.trim();
  if (entry.primaryContainers.length > 0) {
    return `${entry.primaryContainers.join("::")}::${base}`;
  }
  return base;
}

function formatAnySymbolDisplayName(
  entry: FlattenedAnySymbol,
  languageId: string | undefined,
  lines?: readonly string[],
): string {
  if (entry.outlineKind === "impl") {
    return languageId === "rust" ? formatRustImplDisplayName(entry, lines) : entry.rawName.trim();
  }
  if (entry.primaryContainers.length === 0) {
    return entry.bareName;
  }
  const sep = languageId === "rust" ? "::" : ".";
  return `${entry.primaryContainers.join(sep)}${sep}${entry.bareName}`;
}

/** Emit a copy-pasteable C# qualified target (`<Containers>.<Name><TypeParams><ParamList>`)
 *  without trailing ` : <ReturnType>` so ambiguous candidate labels round-trip
 *  directly into `c80 body`/`callers`/`refs`. */
function formatCSharpQualifiedTargetLabel(
  entry: Pick<FlattenedAnySymbol, "primaryContainers" | "bareName" | "typeParams" | "paramList">,
): string {
  const prefix = entry.primaryContainers.length > 0 ? `${entry.primaryContainers.join(".")}.` : "";
  return `${prefix}${entry.bareName}${entry.typeParams ?? ""}${entry.paramList ?? ""}`;
}

function toResolvedSymbolTarget(
  entry: FlattenedAnySymbol,
  languageId: string | undefined,
  lines?: readonly string[],
  sameFileTraits?: readonly SameFileRustTrait[],
): ResolvedSymbolTarget {
  const enclosingRustTraitImpl =
    languageId === "rust"
      ? resolveEnclosingRustTraitImpl(entry.parentKind, entry.enclosingRustBlocks, lines, sameFileTraits)
      : undefined;
  return {
    symbol: formatAnySymbolDisplayName(entry, languageId, lines),
    kind: entry.outlineKind,
    cursor: entry.cursor,
    defLine: entry.defLine0 + 1,
    rangeStartLine: entry.effStartLine0 + 1,
    rangeEndLine: entry.effEndLine0 + 1,
    isCallable: entry.isCallable,
    ...(entry.fromWrapperMacro === true ? { fromWrapperMacro: true } : {}),
    ...(enclosingRustTraitImpl !== undefined ? { enclosingRustTraitImpl } : {}),
  };
}

function outlineKindToLspSymbolKind(kind: OutlineSymbolKind): number {
  switch (kind) {
    case "module":
      return 2;
    case "struct":
      return 23;
    case "enum":
      return 10;
    case "trait":
      return 11;
    case "type":
      return 26;
    case "function":
      return 12;
    case "method":
      return 6;
    case "constant":
      return 14;
    case "impl":
      return 19;
    default:
      return 13;
  }
}

/** Merge synthesized Rust wrapper-macro functions and methods into `callables`
 *  with strict LSP-wins deduplication so `c80 callers` resolves callables
 *  inside `cfg_net! { ... }` / `cfg_not_wasip1! { ... }` directly and through
 *  `pub use` barrels without duplicating LSP-expanded nodes. */
function appendRustWrapperMacroCallables(
  callables: FlattenedCallable[],
  lines: readonly string[],
  kindScheme: KindScheme,
): void {
  const macroItems = scanRustWrapperMacros(lines);
  if (macroItems.length === 0) {
    return;
  }

  const alreadyPresent = (
    item: RustWrapperMacroItem,
    primaryContainers: readonly string[],
  ): boolean =>
    callables.some((existing) => {
      if (existing.bareName !== item.name) {
        return false;
      }
      const existingDefLine0 = existing.selectionRange?.start.line ?? existing.range.start.line;
      if (existingDefLine0 === item.defLine0) {
        return true;
      }
      const existingStartLine0 = existing.range.start.line;
      const existingEndLine0 = existing.range.end.line;
      if (existingStartLine0 <= item.endLine0 && item.startLine0 <= existingEndLine0) {
        return (
          existing.primaryContainers.length === primaryContainers.length &&
          existing.primaryContainers.every((c, idx) => c === primaryContainers[idx])
        );
      }
      return false;
    });

  const walk = (
    item: RustWrapperMacroItem,
    ancestorPrimary: readonly string[],
    ancestorAliases: readonly (readonly string[])[],
    parentKind: OutlineSymbolKind | undefined,
    ancestorRustBlocks: readonly EnclosingRustBlock[],
  ): void => {
    if ((item.kind === "function" || item.kind === "method") && !alreadyPresent(item, ancestorPrimary)) {
      const lspKind = item.kind === "method" ? 6 : 12;
      const kind = kindScheme === "lsp" ? lspKind : lspKind - 1;
      callables.push({
        rawName: item.rawName,
        bareName: item.name,
        primaryContainers: [...ancestorPrimary],
        containerAliasLayers: ancestorAliases.map((layer) => [...layer]),
        range: {
          start: { line: item.startLine0, character: item.startChar0 },
          end: { line: item.endLine0, character: item.endChar0 },
        },
        selectionRange: {
          start: { line: item.defLine0, character: item.defChar0 },
          end: { line: item.defLine0, character: item.defChar0 + Math.max(1, item.name.length) },
        },
        kind,
        ...(parentKind !== undefined ? { parentKind } : {}),
        ...(ancestorRustBlocks.length > 0 ? { enclosingRustBlocks: [...ancestorRustBlocks] } : {}),
      });
    }

    if (item.children.length > 0) {
      const parsed = containerAliasesFor(item.rawName);
      const nextPrimary = [...ancestorPrimary, parsed.primary];
      const nextAliases = [...ancestorAliases, parsed.aliases];
      const nextParentKind: OutlineSymbolKind | undefined =
        item.kind === "impl" || item.kind === "module" || item.kind === "trait" ? item.kind : parentKind;
      const nextBlocks: EnclosingRustBlock[] =
        item.kind === "impl" || item.kind === "module"
          ? [
              ...ancestorRustBlocks,
              {
                kind: item.kind,
                defLine0: item.defLine0,
                effStartLine0: item.startLine0,
                effEndLine0: item.endLine0,
                rawName: item.rawName.trim(),
              },
            ]
          : [...ancestorRustBlocks];
      for (const child of item.children) {
        walk(child, nextPrimary, nextAliases, nextParentKind, nextBlocks);
      }
    }
  };

  for (const item of macroItems) {
    const ownPrimary: string[] = [];
    const ownAliases: string[][] = [];
    const ownBlocks: EnclosingRustBlock[] = [];
    let ownParentKind: OutlineSymbolKind | undefined;
    for (const h of item.hostContainers) {
      const parsed = containerAliasesFor(h.rawName);
      ownPrimary.push(parsed.primary);
      ownAliases.push(parsed.aliases);
      ownParentKind = h.kind;
      ownBlocks.push({
        kind: h.kind,
        defLine0: h.defLine0,
        effStartLine0: h.startLine0,
        effEndLine0: h.endLine0,
        rawName: h.rawName.trim(),
      });
    }
    walk(item, ownPrimary, ownAliases, ownParentKind, ownBlocks);
  }
}

/** Merge synthesized Rust wrapper-macro symbols into `allSymbols` with strict
 *  LSP-wins deduplication so `c80 body` and `c80 refs` resolve items inside
 *  `cfg_net! { ... }` / `cfg_not_wasip1! { ... }` without duplicating LSP nodes. */
function appendRustWrapperMacroSymbols(
  allSymbols: FlattenedAnySymbol[],
  uri: string,
  lines: readonly string[],
): void {
  const macroItems = scanRustWrapperMacros(lines);
  if (macroItems.length === 0) {
    return;
  }

  const overlapsExisting = (
    item: RustWrapperMacroItem,
    primaryContainers: readonly string[],
  ): FlattenedAnySymbol | undefined =>
    allSymbols.find((existing) => {
      if (item.kind === "impl" && existing.outlineKind === "impl") {
        if (
          existing.defLine0 === item.defLine0 ||
          (existing.effStartLine0 <= item.endLine0 && item.startLine0 <= existing.effEndLine0)
        ) {
          return rustImplHeadersMatch(existing.rawName, item.rawName);
        }
        return false;
      }
      if (existing.bareName !== item.name) {
        return false;
      }
      if (existing.defLine0 === item.defLine0) {
        return true;
      }
      if (existing.effStartLine0 <= item.endLine0 && item.startLine0 <= existing.effEndLine0) {
        return (
          existing.primaryContainers.length === primaryContainers.length &&
          existing.primaryContainers.every((c, idx) => c === primaryContainers[idx])
        );
      }
      return false;
    });

  const addItem = (
    item: RustWrapperMacroItem,
    depth: number,
    ancestorPrimary: readonly string[],
    ancestorAliases: readonly (readonly string[])[],
    ancestorRustBlocks: readonly EnclosingRustBlock[],
    parentKind?: OutlineSymbolKind,
  ): void => {
    const existing = overlapsExisting(item, ancestorPrimary);
    if (existing === undefined) {
      const endLineLen = (lines[item.endLine0] ?? "").length;
      const isCallable = isCallableOutlineKind(item.kind);
      allSymbols.push({
        rawName: item.rawName,
        bareName: item.name,
        primaryContainers: [...ancestorPrimary],
        containerAliasLayers: ancestorAliases.map((layer) => [...layer]),
        range: {
          start: { line: item.startLine0, character: item.startChar0 },
          end: { line: item.endLine0, character: endLineLen },
        },
        effStartLine0: item.startLine0,
        effEndLine0: item.endLine0,
        selectionRange: {
          start: { line: item.defLine0, character: item.defChar0 },
          end: { line: item.defLine0, character: item.defChar0 + Math.max(1, item.name.length) },
        },
        lspKind: outlineKindToLspSymbolKind(item.kind),
        outlineKind: item.kind,
        ...(parentKind !== undefined ? { parentKind } : {}),
        isCallable,
        insideCallable: false,
        depth,
        cursor: { uri, line: item.defLine0, character: item.defChar0 },
        defLine0: item.defLine0,
        enclosingRustBlocks: [...ancestorRustBlocks],
        fromWrapperMacro: true,
      });
    }

    if (item.children.length > 0) {
      const parsed = containerAliasesFor(item.rawName);
      const nextPrimary = [...ancestorPrimary, parsed.primary];
      const nextAliases = [...ancestorAliases, parsed.aliases];
      const nextBlocks: EnclosingRustBlock[] =
        item.kind === "impl" || item.kind === "module"
          ? [
              ...ancestorRustBlocks,
              {
                kind: item.kind,
                defLine0: item.defLine0,
                effStartLine0: item.startLine0,
                effEndLine0: item.endLine0,
                rawName: item.rawName.trim(),
              },
            ]
          : [...ancestorRustBlocks];
      for (const child of item.children) {
        addItem(child, depth + 1, nextPrimary, nextAliases, nextBlocks, item.kind);
      }
    }
  };

  for (const item of macroItems) {
    const ownPrimary: string[] = [];
    const ownAliases: string[][] = [];
    const ownBlocks: EnclosingRustBlock[] = [];
    let ownParentKind: OutlineSymbolKind | undefined;
    for (const h of item.hostContainers) {
      const parsed = containerAliasesFor(h.rawName);
      ownPrimary.push(parsed.primary);
      ownAliases.push(parsed.aliases);
      ownParentKind = h.kind;
      ownBlocks.push({
        kind: h.kind,
        defLine0: h.defLine0,
        effStartLine0: h.startLine0,
        effEndLine0: h.endLine0,
        rawName: h.rawName.trim(),
      });
    }
    addItem(item, item.hostContainers.length, ownPrimary, ownAliases, ownBlocks, ownParentKind);
  }
}

function attachRustRelatedImpls(
  target: ResolvedSymbolTarget,
  winnerEntry: FlattenedAnySymbol,
  allSymbols: readonly FlattenedAnySymbol[],
  lines: readonly string[],
  languageId: string | undefined,
): ResolvedSymbolTarget {
  if (languageId !== "rust" || (target.kind !== "struct" && target.kind !== "enum")) {
    return target;
  }
  const typeName = stripRawIdentPrefix(winnerEntry.bareName, "rust");
  const ownerMods = winnerEntry.primaryContainers;
  const related: RelatedImplRef[] = [];
  for (const sym of allSymbols) {
    if (sym.outlineKind !== "impl") {
      continue;
    }
    if (
      sym.primaryContainers.length !== ownerMods.length ||
      !sym.primaryContainers.every((c, idx) => c === ownerMods[idx])
    ) {
      continue;
    }
    const diskHeader = extractRustImplDiskHeader(lines, sym.defLine0, sym.effStartLine0, sym.effEndLine0);
    const parsed = parseRustImplSpec(diskHeader ?? sym.rawName.trim());
    if (parsed === undefined) {
      continue;
    }
    const withoutModifiers = stripRustLeadingTypeModifiers(parsed.targetPath);
    const normalizedTarget = withoutModifiers.startsWith("self::")
      ? withoutModifiers.slice("self::".length)
      : withoutModifiers;
    if (normalizedTarget.includes("::")) {
      continue;
    }
    if (stripRawIdentPrefix(normalizedTarget, "rust") !== typeName) {
      continue;
    }
    related.push({
      name: formatRustImplDisplayName(sym, lines),
      startLine: sym.effStartLine0 + 1,
      endLine: sym.effEndLine0 + 1,
    });
  }
  if (related.length === 0) {
    return target;
  }
  related.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  return { ...target, relatedImpls: related };
}

function resolveRustImplEntries(
  allSymbols: readonly FlattenedAnySymbol[],
  lines: readonly string[],
  filePath: string,
  rawSpec: string,
  parsedQuery: ParsedRustImplSpec,
): { result: SymbolResolveResult; matchTier: number } {
  interface IndexedRustImpl extends MatchableRustImplItem {
    entry: FlattenedAnySymbol;
    resolved: ResolvedSymbolTarget;
    displayLabel: string;
  }

  const indexed: IndexedRustImpl[] = [];
  for (const entry of allSymbols) {
    if (entry.outlineKind !== "impl") {
      continue;
    }
    const diskHeader = extractRustImplDiskHeader(lines, entry.defLine0, entry.effStartLine0, entry.effEndLine0);
    const parsed =
      (diskHeader !== undefined ? parseRustImplSpec(diskHeader) : undefined) ??
      parseRustImplSpec(entry.rawName.trim());
    if (parsed === undefined) {
      continue;
    }
    const resolved = toResolvedSymbolTarget(entry, "rust", lines);
    const displayLabel = resolved.symbol;
    indexed.push({
      entry,
      resolved,
      moduleContainers: entry.primaryContainers,
      rawName: entry.rawName.trim(),
      parsed,
      rawExact: normalizeRustImplExactForm(entry.rawName.trim()),
      ...(diskHeader !== undefined ? { diskExact: normalizeRustImplExactForm(diskHeader) } : {}),
      insideCallable: entry.insideCallable,
      cursor: resolved.cursor,
      displayLabel,
    });
  }

  const matched = selectMatchingRustImplItemsWithTier(indexed, rawSpec, parsedQuery);
  const surviving = matched.items;
  if (surviving.length === 0) {
    return {
      result: {
        status: "not-found",
        message: `no symbol named '${rawSpec}' found in ${filePath}`,
      },
      matchTier: 0,
    };
  }
  if (surviving.length === 1) {
    return { result: { status: "ok", target: surviving[0].resolved }, matchTier: matched.tier };
  }

  const candidates = surviving.map((item) => toCandidate(item.resolved.cursor, item.displayLabel, "impl"));
  const baseMessage = `multiple declarations match '${rawSpec}' in ${filePath}`;
  const message = hasSameFileAndLabelCollision(candidates)
    ? `${baseMessage}; re-run with <file>:<line>`
    : baseMessage;
  return {
    result: {
      status: "ambiguous",
      candidates,
      message,
      resolvedTargets: surviving.map((item) => ({
        target: item.resolved,
        ...(item.entry.enclosingRustBlocks.length > 0
          ? { enclosingRustBlocks: item.entry.enclosingRustBlocks }
          : {}),
      })),
    },
    matchTier: matched.tier,
  };
}

function resolveRustTraitImplMemberAny(
  allSymbols: readonly FlattenedAnySymbol[],
  lines: readonly string[],
  filePath: string,
  rawSpec: string,
  parsedMember: ParsedRustTraitImplMemberSpec,
  sameFileTraits: readonly SameFileRustTrait[],
): SymbolResolveResult {
  interface IndexedRustTraitImplMember extends MatchableRustImplItem {
    entry: FlattenedAnySymbol;
    resolved: ResolvedSymbolTarget;
  }

  const indexed: IndexedRustTraitImplMember[] = [];
  for (const entry of allSymbols) {
    if (entry.outlineKind === "impl" || !symbolBareMatches(entry.bareName, parsedMember.memberName, "rust")) {
      continue;
    }
    const implInfo = directRustImplParsed(entry.parentKind, entry.enclosingRustBlocks, lines);
    if (implInfo === undefined || !implInfo.parsed.isTraitImpl) {
      continue;
    }
    const resolved = toResolvedSymbolTarget(entry, "rust", lines, sameFileTraits);
    const blockRaw = (implInfo.block.rawName ?? "").trim();
    indexed.push({
      entry,
      resolved,
      moduleContainers: entry.primaryContainers.slice(0, -1),
      rawName: blockRaw,
      parsed: implInfo.parsed,
      rawExact: normalizeRustImplExactForm(blockRaw),
      ...(implInfo.diskHeader !== undefined ? { diskExact: normalizeRustImplExactForm(implInfo.diskHeader) } : {}),
      insideCallable: entry.insideCallable,
      cursor: resolved.cursor,
    });
  }

  const surviving = selectMatchingRustImplItems(indexed, parsedMember.implRaw, parsedMember.implSpec);
  if (surviving.length === 0) {
    return {
      status: "not-found",
      message: `no symbol named '${rawSpec}' found in ${filePath}`,
    };
  }
  if (surviving.length === 1) {
    return { status: "ok", target: surviving[0].resolved };
  }
  const labels = formatRustMemberAmbiguousLabels(surviving, lines);
  const candidates = surviving.map((item, idx) => toCandidate(item.resolved.cursor, labels[idx], item.resolved.kind));
  const baseMessage = `multiple declarations match '${rawSpec}' in ${filePath}`;
  const message = hasSameFileAndLabelCollision(candidates)
    ? `${baseMessage}; re-run with <file>:<line>`
    : baseMessage;
  return {
    status: "ambiguous",
    candidates,
    message,
    resolvedTargets: surviving.map((item) => ({
      target: item.resolved,
      ...(item.entry.enclosingRustBlocks.length > 0
        ? { enclosingRustBlocks: item.entry.enclosingRustBlocks }
        : {}),
    })),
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

export interface ResolveAnySymbolOptions {
  /** Include qualified symbol names as candidate labels on ambiguous refusals. */
  includeQualifiedLabels?: boolean;
  /** Keep field-vs-method collisions strictly ambiguous instead of preferring non-fields. */
  keepFieldCollisionsAmbiguous?: boolean;
  /** On `<file>:<line>`, if no DocumentSymbol declares on `line`, extract a member
   *  declaration directly on `line` when enclosed inside a non-callable container. */
  allowLineFallback?: boolean;
  /** When false (e.g. `c80 refs` / bare `callers` daemon resolution), never
   *  resolve bare Rust `impl` blocks as standalone targets; trait-impl member
   *  specs (`Trait for Type::member`) still resolve directly to the member.
   *  Defaults to `true` (`c80 body` compatibility). */
  allowRustImplBlocks?: boolean;
}

const NON_CALLABLE_CONTAINERS = new Set<OutlineSymbolKind>(["struct", "enum", "interface", "class", "trait"]);

function symbolBareMatches(entryBare: string, queryName: string, languageId: string | undefined): boolean {
  if (entryBare === queryName) {
    return true;
  }
  return stripRawIdentPrefix(entryBare, languageId) === stripRawIdentPrefix(queryName, languageId);
}

/**
 * General symbol resolver for `c80 body` and `c80 refs`: resolves callables AND
 * non-callable declarations (`struct`, `enum`, `trait`, `interface`, `class`,
 * `type`, `field`, `impl`, `module`, top-level `const`/`var`) via
 * `documentSymbols(uri)` with explicit `kindScheme`.
 */
export async function resolveAnySymbolTarget(
  extractor: DocumentSymbolCapable,
  filePath: string,
  spec: CallableSpec,
  kindScheme: KindScheme = "lsp",
  languageId?: string,
  options?: ResolveAnySymbolOptions,
): Promise<SymbolResolveResult> {
  const canonFile = canonicalRoot(filePath);
  const uri = pathToFileURL(canonFile).href;
  let rawText: string | undefined;
  try {
    rawText = fs.readFileSync(canonFile, "utf8");
  } catch {
    return { status: "not-found", message: `file not found: ${filePath}` };
  }
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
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
  if (languageId === "rust") {
    appendRustWrapperMacroSymbols(allSymbols, uri, lines);
  }
  const sameFileTraits: SameFileRustTrait[] | undefined =
    languageId === "rust"
      ? (() => {
          const out: SameFileRustTrait[] = [];
          const seen = new Set<string>();
          for (const s of allSymbols) {
            if (s.outlineKind !== "trait" || s.insideCallable) {
              continue;
            }
            const mods: string[] = [];
            for (const b of s.enclosingRustBlocks) {
              if (b.kind === "module") {
                const modName = rustModuleBlockName(b.rawName);
                if (modName !== undefined && modName.length > 0) {
                  mods.push(modName);
                }
              }
            }
            const key = `${mods.join("::")}\u0000${s.bareName}`;
            if (!seen.has(key)) {
              seen.add(key);
              out.push({ moduleContainers: mods, name: s.bareName });
            }
          }
          return out;
        })()
      : undefined;

  if (spec.kind === "line") {
    if (spec.line < 1 || spec.line > lines.length) {
      return {
        status: "not-found",
        message: `line ${spec.line} is out of range for ${filePath} (${lines.length} lines)`,
      };
    }
    const pairedAll = allSymbols.map((entry) => ({
      entry,
      resolved: toResolvedSymbolTarget(entry, languageId, lines, sameFileTraits),
    }));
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
      return {
        status: "ok",
        target: attachRustRelatedImpls(exact[0].resolved, exact[0].entry, allSymbols, lines, languageId),
      };
    }
    if (exact.length > 1) {
      return {
        status: "ambiguous",
        candidates: exact.map((p) =>
          toCandidate(
            p.resolved.cursor,
            languageId === "csharp"
              ? options?.includeQualifiedLabels === true
                ? formatCSharpQualifiedTargetLabel(p.entry)
                : p.entry.signatureLabel
              : p.entry.outlineKind === "impl"
                ? p.resolved.symbol
                : options?.includeQualifiedLabels === true
                  ? p.resolved.symbol
                  : undefined,
            p.resolved.kind,
          ),
        ),
        message: `multiple symbols defined on ${filePath}:${spec.line}`,
        ...(languageId === "rust"
          ? {
              resolvedTargets: exact.map((p) => ({
                target: p.resolved,
                ...(p.entry.enclosingRustBlocks.length > 0
                  ? { enclosingRustBlocks: p.entry.enclosingRustBlocks }
                  : {}),
              })),
            }
          : {}),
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
      return {
        status: "ok",
        target: attachRustRelatedImpls(
          attachPool[attachedIdx].resolved,
          attachPool[attachedIdx].entry,
          allSymbols,
          lines,
          languageId,
        ),
      };
    }
    const enclosing = pairedAll
      .filter((p) => p.resolved.rangeStartLine <= spec.line && spec.line <= p.resolved.rangeEndLine)
      .sort(
        (a, b) =>
          a.resolved.rangeEndLine - a.resolved.rangeStartLine - (b.resolved.rangeEndLine - b.resolved.rangeStartLine) ||
          b.entry.depth - a.entry.depth ||
          Number(a.entry.outlineKind === "impl") - Number(b.entry.outlineKind === "impl"),
      );
    if (
      options?.allowLineFallback === true &&
      (enclosing.length === 0 || NON_CALLABLE_CONTAINERS.has(enclosing[0].entry.outlineKind))
    ) {
      const decl = extractDeclaredIdentifierOnLine(lines[spec.line - 1] ?? "", languageId);
      if (decl !== undefined) {
        const sep = languageId === "rust" ? "::" : ".";
        const prefix = enclosing.length > 0 ? `${enclosing[0].resolved.symbol}${sep}` : "";
        return {
          status: "ok",
          target: {
            symbol: `${prefix}${decl.name}`,
            kind: enclosing.length > 0 ? "field" : "other",
            cursor: { uri, line: spec.line - 1, character: decl.column },
            defLine: spec.line,
            rangeStartLine: spec.line,
            rangeEndLine: spec.line,
            isCallable: false,
          },
        };
      }
    }
    if (enclosing.length > 0) {
      return {
        status: "ok",
        target: attachRustRelatedImpls(enclosing[0].resolved, enclosing[0].entry, allSymbols, lines, languageId),
      };
    }
    return {
      status: "not-found",
      message: `no symbol found at ${filePath}:${spec.line}`,
    };
  }

  const trimmedSpec = spec.symbolSpec.trim();
  if (languageId === "rust") {
    const parsedRustImpl = parseRustImplSpec(trimmedSpec);
    const parsedTraitImplMember = parseRustTraitImplMemberSpec(trimmedSpec);
    if (options?.allowRustImplBlocks !== false && parsedRustImpl !== undefined) {
      const implAttempt = resolveRustImplEntries(allSymbols, lines, filePath, spec.symbolSpec, parsedRustImpl);
      if (parsedTraitImplMember === undefined) {
        return implAttempt.result;
      }
      // Only let an impl-block match preempt trait-impl member lookup when the
      // impl matched at Tiers 1-3; a weak Tier-4 tail-only match (e.g.
      // `Factory for Error::Error` matching `impl Factory for Error`) must try
      // the member (`type Error`) first and fall back to the impl only if absent.
      if (implAttempt.result.status !== "not-found" && implAttempt.matchTier > 0 && implAttempt.matchTier <= 3) {
        return implAttempt.result;
      }
      const memberRes = resolveRustTraitImplMemberAny(
        allSymbols,
        lines,
        filePath,
        spec.symbolSpec,
        parsedTraitImplMember,
        sameFileTraits ?? [],
      );
      if (memberRes.status !== "not-found") {
        return memberRes;
      }
      return implAttempt.result.status !== "not-found" ? implAttempt.result : memberRes;
    }
    if (parsedTraitImplMember !== undefined) {
      return resolveRustTraitImplMemberAny(
        allSymbols,
        lines,
        filePath,
        spec.symbolSpec,
        parsedTraitImplMember,
        sameFileTraits ?? [],
      );
    }
    if (options?.allowRustImplBlocks === false && parsedRustImpl !== undefined) {
      return {
        status: "not-found",
        message: `no symbol named '${spec.symbolSpec}' found in ${filePath}`,
      };
    }
  }
  const isExplicitImpl = /^impl\b/.test(trimmedSpec);
  const parsed = splitQualifiedCallableSpec(trimmedSpec);
  const csQuery = languageId === "csharp" ? parseCSharpDocSymbolName(parsed.name) : undefined;
  const rustGenericBaseName =
    languageId === "rust" ? stripRustTrailingGenericArgs(parsed.name) : undefined;

  const matchesNonImpl = (entry: FlattenedAnySymbol, allowRustGenericStrip: boolean): boolean => {
    if (languageId === "csharp" ? entry.signatureLabel === trimmedSpec : entry.rawName.trim() === trimmedSpec) {
      return true;
    }
    if (isExplicitImpl) {
      return false;
    }
    if (languageId === "csharp" && csQuery !== undefined) {
      if (!symbolBareMatches(entry.bareName, csQuery.bareName, languageId)) {
        return false;
      }
      if (csQuery.paramList !== undefined && entry.paramList !== csQuery.paramList) {
        return false;
      }
      if (csQuery.typeParams !== undefined) {
        if (isCSharpConversionOperatorName(csQuery.bareName)) {
          if (entry.typeParams !== csQuery.typeParams) {
            return false;
          }
        } else if ((entry.typeArity ?? 0) !== csharpTypeParamArity(csQuery.typeParams)) {
          return false;
        }
      }
      if (parsed.containers.length === 0) {
        return true;
      }
      return matchesContainerSuffix(entry.containerAliasLayers, parsed.containers);
    }
    const bareMatched =
      symbolBareMatches(entry.bareName, parsed.name, languageId) ||
      (allowRustGenericStrip &&
        rustGenericBaseName !== undefined &&
        RUST_GENERIC_TYPE_KINDS.has(entry.outlineKind) &&
        symbolBareMatches(entry.bareName, rustGenericBaseName, languageId));
    if (!bareMatched) {
      return false;
    }
    if (parsed.containers.length === 0) {
      return true;
    }
    return matchesContainerSuffix(entry.containerAliasLayers, parsed.containers);
  };

  let matched = allSymbols.filter((entry) => matchesNonImpl(entry, false));
  if (matched.length === 0 && rustGenericBaseName !== undefined) {
    matched = allSymbols.filter((entry) => matchesNonImpl(entry, true));
  }

  const dedup = new Map<string, { entry: FlattenedAnySymbol; resolved: ResolvedSymbolTarget }>();
  for (const entry of matched) {
    const resolved = toResolvedSymbolTarget(entry, languageId, lines, sameFileTraits);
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

  // When a C# query gives an explicit parameter list without generic type
  // parameters (e.g. `Tricky.Create()`), prefer the non-generic overload over
  // generic siblings (`Tricky.Create<T>()`), while bare `Tricky.Create` stays ambiguous.
  if (
    languageId === "csharp" &&
    csQuery !== undefined &&
    csQuery.paramList !== undefined &&
    csQuery.typeParams === undefined &&
    surviving.length > 1
  ) {
    const nonGeneric = surviving.filter((p) => (p.entry.typeArity ?? 0) === 0);
    if (nonGeneric.length > 0 && nonGeneric.length < surviving.length) {
      surviving = nonGeneric;
    }
  }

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

  // Narrow container-qualified queries by path specificity (and on Rust prefer
  // `trait` declarations ahead of `impl Trait for Type` methods) before refusing.
  if (surviving.length > 1 && parsed.containers.length > 0) {
    surviving = narrowQualifiedByContainerSpecificity(surviving, parsed.containers, languageId);
  }

  // For a bare Rust type name matching both `struct Foo` and `impl Foo`,
  // prefer the real type declaration instead of refusing as ambiguous.
  if (surviving.length > 1 && parsed.containers.length === 0 && !isExplicitImpl) {
    const nonImpl = surviving.filter((p) => p.entry.outlineKind !== "impl");
    if (nonImpl.length > 0 && nonImpl.length < surviving.length) {
      surviving = nonImpl;
    }
  }

  // Prefer non-field declarations for `body` (e.g. Rust `Config::timeout` getter
  // method colliding with struct field `Config.timeout`), while keeping field
  // collisions ambiguous for `refs` when `keepFieldCollisionsAmbiguous` is set.
  if (surviving.length > 1 && options?.keepFieldCollisionsAmbiguous !== true) {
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
    return {
      status: "ok",
      target: attachRustRelatedImpls(surviving[0].resolved, surviving[0].entry, allSymbols, lines, languageId),
    };
  }
  const rustAmbiguousLabels =
    languageId === "rust" ? formatRustMemberAmbiguousLabels(surviving, lines) : undefined;
  const candidates = surviving.map((p, idx) =>
    toCandidate(
      p.resolved.cursor,
      languageId === "csharp"
        ? options?.includeQualifiedLabels === true
          ? formatCSharpQualifiedTargetLabel(p.entry)
          : p.entry.signatureLabel
        : p.entry.outlineKind === "impl"
          ? p.resolved.symbol
          : languageId === "rust" &&
              (p.resolved.enclosingRustTraitImpl !== undefined || options?.includeQualifiedLabels === true)
            ? rustAmbiguousLabels?.[idx]
            : options?.includeQualifiedLabels === true
              ? p.resolved.symbol
              : undefined,
      p.resolved.kind,
    ),
  );
  const collisionCandidates = surviving.map((p, idx) => ({
    ...candidates[idx],
    label: languageId === "csharp" ? formatCSharpQualifiedTargetLabel(p.entry) : p.resolved.symbol,
  }));
  const baseMessage = `multiple declarations match '${spec.symbolSpec}' in ${filePath}`;
  const message = hasSameFileAndLabelCollision(collisionCandidates)
    ? `${baseMessage}; re-run with <file>:<line>`
    : baseMessage;
  return {
    status: "ambiguous",
    candidates,
    message,
    ...(languageId === "rust"
      ? {
          resolvedTargets: surviving.map((p) => ({
            target: p.resolved,
            ...(p.entry.enclosingRustBlocks.length > 0
              ? { enclosingRustBlocks: p.entry.enclosingRustBlocks }
              : {}),
          })),
        }
      : {}),
  };
}
