/**
 * Pure, data-oriented core for `c80 find` and bare-symbol target resolution.
 *
 * Normalizes raw LSP `workspace/symbol` (and TS `getNavigateToItems`) results
 * across all 5 supported languages into strictly workspace-owned, deterministically
 * ranked `FindEntry` records with body-stripped single-line signatures, direct
 * `c80 body` round-trip targets, and shell-safe (< 9.5 KB) token budgeting.
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { parseGoPackageClause } from "../core/goExtraction";
import {
  containerAliasesFor,
  csharpTypeParamArity,
  inspectCSharpTypeAtLine,
  isImportDeclarationLine,
  mapOutlineSymbolKind,
  normalizeCSharpParamList,
  parseCSharpDocSymbolName,
  parseRoslynContainerName,
  splitQualifiedCallableSpec,
  stripLeadingRustAttributes,
  stripLeadingTsDecorators,
  type OutlineSymbolKind,
} from "./addressing";
import { isInsideWorkspace, isTestReferenceSite, type LineSpan0 } from "./callersCore";
import { isIgnoredScanDir } from "./ignoreDirs";
import { languageForFile } from "./language";
import {
  extractCompactSignature,
  extractPythonDunderAll,
  extractTsExplicitExports,
  isCSharpExported,
} from "./outlineCore";
import { canonicalRoot } from "./paths";
import type { CliError } from "./protocol";

export const DEFAULT_FIND_MAX_RESULTS = 20;
export const DEFAULT_FIND_BUDGET = 2000;
export const FIND_SHELL_SAFE_BYTES = 9500;
export const MAX_FIND_SIGNATURE_CHARS = 160;

export interface FindEntry {
  symbol: string;
  qualifiedName: string;
  kind: OutlineSymbolKind;
  file: string; // workspace-relative in text; canonical absolute in JSON (matching callers/refs)
  line: number; // 1-based declaration line
  languageId: string;
  signature: string;
  isTest: boolean;
  /** Ready-to-paste `c80` target (`<relPath>::<qualifiedName>`). */
  target: string;
}

export interface FindResult {
  query: string;
  languageId: string; // canonical languageId or "multi" when merged across workspace languages
  matches: FindEntry[];
  totalMatches: number;
  shownMatches: number;
  truncated: boolean;
}

export interface BatchFindItem {
  query: string;
  ok: boolean;
  result?: FindResult;
  error?: CliError;
}

export interface BatchFindResult {
  batch: true;
  results: BatchFindItem[];
  truncated?: boolean;
  omittedCount?: number;
}

export interface BudgetedBatchFind {
  items: BatchFindItem[];
  truncated: boolean;
  omittedCount: number;
  anyOk: boolean;
}

export interface RawWorkspaceSymbol {
  name?: unknown;
  kind?: unknown;
  containerName?: unknown;
  containerKind?: unknown;
  kindModifiers?: unknown;
  location?: {
    uri?: unknown;
    range?: {
      start?: { line?: unknown; character?: unknown };
      end?: { line?: unknown; character?: unknown };
    };
  };
}

export interface RankedFindCandidate {
  entry: FindEntry;
  relPath: string;
  exported: boolean;
  matchTier: number;
  /** Horizontal declaration span on `entry.line` (0-based columns) when known. */
  defStartChar0?: number;
  defEndChar0?: number;
  /** True when `adjustDeclarationLine0` advanced past leading doc/attribute/decorator lines. */
  adjustedLine?: boolean;
}

export interface ParsedFindQuery {
  raw: string;
  isQualified: boolean;
  containers: string[];
  leafName: string;
  lspQuery: string;
}

const KIND_ALIASES = new Map<string, OutlineSymbolKind>([
  ["module", "module"],
  ["mod", "module"],
  ["class", "class"],
  ["struct", "struct"],
  ["interface", "interface"],
  ["trait", "trait"],
  ["enum", "enum"],
  ["type", "type"],
  ["impl", "impl"],
  ["function", "function"],
  ["fn", "function"],
  ["func", "function"],
  ["method", "method"],
  ["constructor", "constructor"],
  ["constant", "constant"],
  ["const", "constant"],
  ["variable", "variable"],
  ["var", "variable"],
  ["field", "field"],
  ["property", "field"],
  ["prop", "field"],
  ["reexport", "reexport"],
  ["import", "import"],
  ["macro", "macro"],
  ["other", "other"],
]);

export const VALID_FIND_KIND_LIST =
  "fn/function, method, constructor, class, struct, interface, trait, enum, type, impl, const/constant, var/variable, field, module, reexport, macro, other";

const CONTAINER_OR_CALLABLE_KINDS = new Set<OutlineSymbolKind>([
  "function",
  "method",
  "constructor",
  "class",
  "struct",
  "interface",
  "trait",
  "enum",
  "impl",
]);

/** Parse a comma-separated `--kind` filter into canonical `OutlineSymbolKind`s. */
export function parseFindKindFilter(
  raw: string,
): { ok: true; kinds: Set<OutlineSymbolKind> } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: `--kind must not be empty; expected comma-separated kinds (${VALID_FIND_KIND_LIST})` };
  }
  const kinds = new Set<OutlineSymbolKind>();
  for (const part of trimmed.split(",")) {
    const token = part.trim().toLowerCase();
    if (token.length === 0) {
      return {
        ok: false,
        message: `invalid --kind '${raw}'; empty kind entry (expected comma-separated: ${VALID_FIND_KIND_LIST})`,
      };
    }
    const mapped = KIND_ALIASES.get(token);
    if (mapped === undefined) {
      return {
        ok: false,
        message: `invalid --kind '${part.trim()}'; expected one of: ${VALID_FIND_KIND_LIST}`,
      };
    }
    kinds.add(mapped);
  }
  return { ok: true, kinds };
}

const OUTSIDE_WORKSPACE_FILE_FILTER = "\u0000outside";

/** Normalize a `--file <path|substr>` filter to workspace-relative POSIX slashes.
 *  Preserves a single trailing `/` when the caller passed a directory prefix so
 *  `--file src/` matches only paths inside a `src/` segment rather than sibling
 *  names like `tests/src_helper.ts`. Paths escaping or outside `workspaceRoot`
 *  return a non-matching sentinel so they never silently match workspace files. */
export function normalizeFindFileFilter(raw: string, workspaceRoot: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const hasTrailingSlash = /[\\/]+$/.test(trimmed);
  if (path.isAbsolute(trimmed)) {
    const canonFile = canonicalRoot(trimmed);
    const canonWs = canonicalRoot(workspaceRoot);
    if (!isInsideWorkspace(canonFile, canonWs)) {
      return OUTSIDE_WORKSPACE_FILE_FILTER;
    }
    const rel = path.relative(canonWs, canonFile).split(path.sep).join("/");
    if (rel.length === 0) {
      return "";
    }
    return hasTrailingSlash ? `${rel}/` : rel;
  }
  const posix = path.posix.normalize(trimmed.replace(/\\/g, "/"));
  if (posix === ".." || posix.startsWith("../") || posix.startsWith("/")) {
    return OUTSIDE_WORKSPACE_FILE_FILTER;
  }
  const stripped = posix.replace(/\/+$/, "");
  if (stripped.length === 0 || stripped === ".") {
    return "";
  }
  return hasTrailingSlash ? `${stripped}/` : stripped;
}

export function matchesFindFileFilter(relPath: string, normalizedFilter: string): boolean {
  if (normalizedFilter.length === 0) {
    return true;
  }
  if (normalizedFilter.endsWith("/")) {
    return relPath.startsWith(normalizedFilter) || relPath.includes(`/${normalizedFilter}`);
  }
  return relPath === normalizedFilter || relPath.includes(normalizedFilter);
}

/** Canonical language identifier reported on `FindEntry` / `FindResult`. */
export function canonicalFindLanguage(filePath: string, fallbackLang: string): string {
  const raw = languageForFile(filePath) ?? fallbackLang;
  if (raw === "typescriptreact") {
    return "typescript";
  }
  if (raw === "javascriptreact") {
    return "javascript";
  }
  return raw;
}

/** Workspace-relative POSIX path for display and `entry.target`. */
export function findRelPath(absFile: string, workspaceRoot: string): string {
  const canonFile = canonicalRoot(absFile);
  const canonWs = canonicalRoot(workspaceRoot);
  return path.relative(canonWs, canonFile).split(path.sep).join("/");
}

/** True when `absFile` is strictly inside `canonicalWorkspaceRoot` and has no
 *  forbidden dependency, artifact, virtualenv, or VCS directory segment. */
export function isWorkspaceOwnedFindFile(absFile: string, canonicalWorkspaceRoot: string): boolean {
  if (!isInsideWorkspace(absFile, canonicalWorkspaceRoot)) {
    return false;
  }
  const rel = path.relative(canonicalWorkspaceRoot, canonicalRoot(absFile));
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  const segments = rel.split(path.sep);
  // Check directory segments (everything before the file basename).
  for (let i = 0; i < segments.length - 1; i++) {
    if (isIgnoredScanDir(segments[i])) {
      return false;
    }
  }
  return true;
}

/** Resolve a raw LSP URI to a canonical workspace-owned file path, rejecting
 *  non-`file:` schemes (such as `roslyn-source-generated://`), external paths,
 *  and forbidden artifact/dependency directories. */
export function resolveWorkspaceFindUri(
  uri: unknown,
  canonicalWorkspaceRoot: string,
  fileExists: (absPath: string) => boolean = defaultFileExists,
): { canonFile: string; relPath: string } | undefined {
  if (typeof uri !== "string" || !uri.toLowerCase().startsWith("file:")) {
    return undefined;
  }
  let fsPath: string;
  try {
    fsPath = fileURLToPath(uri);
  } catch {
    return undefined;
  }
  const canonFile = canonicalRoot(fsPath);
  if (!isWorkspaceOwnedFindFile(canonFile, canonicalWorkspaceRoot)) {
    return undefined;
  }
  if (!fileExists(canonFile)) {
    return undefined;
  }
  const relPath = path.relative(canonicalWorkspaceRoot, canonFile).split(path.sep).join("/");
  return { canonFile, relPath };
}

function defaultFileExists(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function defaultReadText(absPath: string): string | undefined {
  try {
    return fs.readFileSync(absPath, "utf8");
  } catch {
    return undefined;
  }
}

function splitDiskLines(rawText: string): string[] {
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (normalized.length === 0) {
    return [];
  }
  return normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
}

function isTsLike(languageId: string): boolean {
  return (
    languageId === "typescript" ||
    languageId === "typescriptreact" ||
    languageId === "javascript" ||
    languageId === "javascriptreact"
  );
}

/** Decompose a `find` or bare-symbol query into its qualifier containers,
 *  leaf name, and the underlying LSP `workspace/symbol` query string. */
export function extractFindQueryTerm(rawQuery: string): ParsedFindQuery {
  const raw = rawQuery.trim();
  const split = splitQualifiedCallableSpec(raw);
  const rawLeaf = split.name.trim();
  // Strip any C# overload parameter list (`Process(int)` -> `Process`) and
  // trailing generic type parameters (`ParseGen<T>` -> `ParseGen`) before
  // querying LSP `workspace/symbol`, which indexes bare member names.
  const lspLeaf = stripParamListSuffix(rawLeaf);
  const cleanLeaf = stripGenericTypeArgsSuffix(lspLeaf);
  return {
    raw,
    isQualified: split.containers.length > 0,
    containers: split.containers,
    leafName: rawLeaf,
    lspQuery: cleanLeaf.length > 0 ? cleanLeaf : raw,
  };
}

function normalizeQualifierSeparator(s: string): string {
  return s.replace(/::/g, ".");
}

function stripParamListSuffix(name: string): string {
  const idx = name.indexOf("(");
  return idx > 0 ? name.slice(0, idx).trim() : name.trim();
}

function stripGenericTypeArgsSuffix(name: string): string {
  const trimmed = name.trim();
  if (!trimmed.endsWith(">")) {
    return trimmed;
  }
  let depth = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed[i];
    if (ch === ">") {
      depth++;
    } else if (ch === "<") {
      depth--;
      if (depth === 0) {
        return i > 0 ? trimmed.slice(0, i).trim() : trimmed;
      }
    }
  }
  return trimmed;
}

/** Extract an explicit overload parameter list and/or generic suffix (e.g.
 *  `(int)` or `<T>(int)` or `<T>`) from a query leaf, if present. */
export function extractExplicitOverloadSuffix(rawQuery: string): string {
  const leaf = extractFindQueryTerm(rawQuery).leafName;
  const parenIdx = leaf.indexOf("(");
  if (parenIdx > 0) {
    const head = leaf.slice(0, parenIdx).trim();
    const paramSuffix = leaf.slice(parenIdx).trim();
    const bareHead = stripGenericTypeArgsSuffix(head);
    const genericSuffix = head.slice(bareHead.length).trim();
    return `${genericSuffix}${paramSuffix}`;
  }
  const bareHead = stripGenericTypeArgsSuffix(leaf);
  return leaf.slice(bareHead.length).trim();
}

/** Preserve an explicit overload parameter list / generic suffix from
 *  `rawBareSymbol` onto a resolved `qualifiedName` when absent so emitted
 *  ambiguous candidate labels remain copy-pasteable and unambiguous. */
export function preserveExplicitTargetSuffix(qualifiedName: string, rawBareSymbol: string): string {
  const base = qualifiedName.trim();
  if (base.length === 0) {
    return rawBareSymbol.trim();
  }
  const suffix = extractExplicitOverloadSuffix(rawBareSymbol);
  if (suffix.length === 0) {
    return base;
  }
  const baseLeaf = extractFindQueryTerm(base).leafName;
  if (baseLeaf.endsWith(suffix)) {
    return base;
  }
  if (suffix.includes("(") && baseLeaf.includes("(")) {
    return base;
  }
  if (suffix.startsWith("<") && suffix.includes("(")) {
    const parenIdx = suffix.indexOf("(");
    const genericPart = suffix.slice(0, parenIdx);
    const paramPart = suffix.slice(parenIdx);
    if (baseLeaf.endsWith(genericPart)) {
      return `${base}${paramPart}`;
    }
  }
  return `${base}${suffix}`;
}

/** Deterministic match tier for ranking:
 *  - `0`: exact case-sensitive match
 *  - `1`: exact case-insensitive match
 *  - `2`: prefix match (case-insensitive)
 *  - `3`: substring match (case-insensitive)
 *  - `null`: non-match (filtered out to suppress unrelated LSP fuzzy noise) */
export function computeFindMatchTier(
  rawQuery: string,
  symbol: string,
  qualifiedName: string,
  scopePrefixes?: readonly string[],
): number | null {
  const parsed = extractFindQueryTerm(rawQuery);
  const q = parsed.raw;
  if (q.length === 0) {
    return null;
  }

  if (parsed.isQualified) {
    const wantLeaf = stripGenericTypeArgsSuffix(stripParamListSuffix(parsed.leafName));
    const wantNorm = [...parsed.containers, wantLeaf].join(".");
    const wantLower = wantNorm.toLowerCase();
    const qnNorm = normalizeQualifierSeparator(qualifiedName);
    const targets: string[] = [qnNorm];
    if (scopePrefixes !== undefined) {
      for (const rawPrefix of scopePrefixes) {
        const prefix = normalizeQualifierSeparator(rawPrefix.trim());
        if (prefix.length > 0) {
          targets.push(`${prefix}.${qnNorm}`);
        }
      }
    }

    let bestTier: number | null = null;
    const record = (tier: number): void => {
      if (bestTier === null || tier < bestTier) {
        bestTier = tier;
      }
    };
    const wantContainersLower = parsed.containers.map((p) => p.toLowerCase());
    const wantLeafLower = wantLeaf.toLowerCase();

    for (const tNorm of targets) {
      const tLower = tNorm.toLowerCase();
      if (tNorm === wantNorm || tNorm.endsWith(`.${wantNorm}`) || tNorm.endsWith(`/${wantNorm}`)) {
        return 0;
      }
      if (tLower === wantLower || tLower.endsWith(`.${wantLower}`) || tLower.endsWith(`/${wantLower}`)) {
        record(1);
        continue;
      }

      const tParts = tNorm.split(".");
      if (tParts.length <= parsed.containers.length) {
        continue;
      }
      const symLower = tParts[tParts.length - 1].toLowerCase();
      const entryContainersLower = tParts.slice(0, -1).map((p) => p.toLowerCase());
      const offset = entryContainersLower.length - wantContainersLower.length;
      if (offset < 0) {
        continue;
      }
      let containersMatch = true;
      for (let i = 0; i < wantContainersLower.length; i++) {
        if (entryContainersLower[offset + i] !== wantContainersLower[i]) {
          containersMatch = false;
          break;
        }
      }
      if (!containersMatch) {
        continue;
      }
      if (symLower.startsWith(wantLeafLower)) {
        record(2);
      } else if (symLower.includes(wantLeafLower)) {
        record(3);
      }
    }
    return bestTier;
  }

  const qBase = stripGenericTypeArgsSuffix(stripParamListSuffix(q));
  const qLower = qBase.toLowerCase();
  const symLower = symbol.toLowerCase();

  // Bare (unqualified) queries match the symbol's own name so searching for a
  // container type (e.g. `ClusterVNodeStartup`) does not sweep in every method
  // whose `qualifiedName` merely starts with that container prefix.
  if (symbol === qBase) {
    return 0;
  }
  if (symLower === qLower) {
    return 1;
  }
  if (symLower.startsWith(qLower)) {
    return 2;
  }
  if (symLower.includes(qLower)) {
    return 3;
  }
  return null;
}

const MAX_DECLARATION_SCAN_LINES = 40;
const MAX_RUST_HEADER_SCAN_LINES = 32;

/** Return the character length of a Rust char literal starting at `line[start] === "'"`,
 *  or `0` when the apostrophe begins a lifetime (`'a`, `'static`, `'_`). */
function matchRustCharLiteralLength(line: string, start: number): number {
  if (line[start] !== "'" || start + 2 >= line.length) {
    return 0;
  }
  const next = line[start + 1];
  if (next === "'") {
    return 0;
  }
  if (next === "\\") {
    const esc = line[start + 2];
    if (esc === "u" && line[start + 3] === "{") {
      const closeBrace = line.indexOf("}", start + 4);
      if (closeBrace > start + 4 && line[closeBrace + 1] === "'") {
        return closeBrace + 2 - start;
      }
      return 0;
    }
    if (esc === "x") {
      if (start + 5 < line.length && line[start + 5] === "'") {
        return 6;
      }
      return 0;
    }
    if (start + 3 < line.length && line[start + 3] === "'") {
      return 4;
    }
    return 0;
  }
  if (line[start + 2] === "'") {
    return 3;
  }
  const code = line.charCodeAt(start + 1);
  if (code >= 0xd800 && code <= 0xdbff && start + 3 < line.length && line[start + 3] === "'") {
    return 4;
  }
  return 0;
}

/** Match a Rust raw string opener (`r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`)
 *  at `line[j] === "r"`, returning the `#` count and index of `"`. */
function matchRustRawStringOpen(line: string, j: number): { hashes: number; quoteIdx: number } | undefined {
  if (line[j] !== "r") {
    return undefined;
  }
  const prev = j > 0 ? line[j - 1] : "";
  const validBoundary =
    j === 0 ||
    !/[A-Za-z0-9_]/.test(prev) ||
    ((prev === "b" || prev === "c") && (j < 2 || !/[A-Za-z0-9_]/.test(line[j - 2])));
  if (!validBoundary) {
    return undefined;
  }
  let p = j + 1;
  while (p < line.length && line[p] === "#") {
    p++;
  }
  if (line[p] === '"') {
    return { hashes: p - (j + 1), quoteIdx: p };
  }
  return undefined;
}

/** Advance past leading pure-comment, attribute, or decorator lines when an LSP
 *  returns a symbol range starting on doc comments / `#[test]` / `@decorator`.
 *  Tracks nested delimiter balance (`()`/`[]`/`{}`) outside strings and comments
 *  so multi-line decorators and attributes advance cleanly to the declaration. */
export function adjustDeclarationLine0(
  lines: readonly string[],
  startLine0: number,
  endLine0: number,
  languageId: string,
): number {
  if (startLine0 < 0 || startLine0 >= lines.length || endLine0 <= startLine0) {
    return Math.max(0, Math.min(lines.length - 1, startLine0));
  }
  const limit = Math.min(lines.length - 1, endLine0, startLine0 + MAX_DECLARATION_SCAN_LINES);
  const isRust = languageId === "rust";
  const isPy = languageId === "python";
  const isCs = languageId === "csharp";
  const isTs = isTsLike(languageId);

  let blockCommentDepth = 0;
  let inAttr = false;
  let inDecoratorAttr = false;
  let inAngleAttr = false;
  let attrDepth = 0;
  let stringQuote: string | undefined;
  let rawRustHashes = -1;
  const identCharRe = isTs ? /[A-Za-z0-9_$]/ : /[A-Za-z0-9_]/;

  const scanAngleBalance = (line: string, startCol: number): number => {
    let j = startCol;
    while (j < line.length) {
      const ch = line[j];
      const next = line[j + 1] ?? "";

      if (blockCommentDepth > 0) {
        if (ch === "*" && next === "/") {
          blockCommentDepth--;
          j += 2;
        } else {
          j++;
        }
        continue;
      }

      if (stringQuote !== undefined) {
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === stringQuote) {
          stringQuote = undefined;
        }
        j++;
        continue;
      }

      if (ch === "/" && next === "/") {
        return -1;
      }
      if (ch === "/" && next === "*") {
        blockCommentDepth = 1;
        j += 2;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        stringQuote = ch;
        j++;
        continue;
      }
      // Arrow function types like `<(x: number) => void>` must not close `<`.
      if (ch === "=" && next === ">") {
        j += 2;
        continue;
      }
      if (ch === "<") {
        attrDepth++;
      } else if (ch === ">") {
        if (attrDepth > 0) {
          attrDepth--;
          if (attrDepth === 0) {
            return j + 1;
          }
        }
      }
      j++;
    }
    if (stringQuote === '"' || stringQuote === "'") {
      stringQuote = undefined;
    }
    return -1;
  };

  const scanAttrBalance = (line: string, startCol: number): number => {
    let j = startCol;
    while (j < line.length) {
      const ch = line[j];
      const next = line[j + 1] ?? "";

      if (blockCommentDepth > 0) {
        if (isRust && ch === "/" && next === "*") {
          blockCommentDepth++;
          j += 2;
        } else if (ch === "*" && next === "/") {
          blockCommentDepth--;
          j += 2;
        } else {
          j++;
        }
        continue;
      }

      if (rawRustHashes >= 0) {
        if (ch === '"') {
          let h = 0;
          while (h < rawRustHashes && line[j + 1 + h] === "#") {
            h++;
          }
          if (h === rawRustHashes) {
            rawRustHashes = -1;
            j += 1 + h;
            continue;
          }
        }
        j++;
        continue;
      }

      if (stringQuote !== undefined) {
        if (stringQuote.length === 3) {
          if (ch === "\\") {
            j += 2;
            continue;
          }
          if (line.startsWith(stringQuote, j)) {
            stringQuote = undefined;
            j += 3;
            continue;
          }
          j++;
          continue;
        }
        if (isCs && stringQuote === '@"') {
          if (ch === '"' && next === '"') {
            j += 2;
            continue;
          }
          if (ch === '"') {
            stringQuote = undefined;
            j++;
            continue;
          }
          j++;
          continue;
        }
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === stringQuote) {
          stringQuote = undefined;
        }
        j++;
        continue;
      }

      if (isPy && ch === "#") {
        return -1;
      }
      if (!isPy && ch === "/" && next === "/") {
        return -1;
      }
      if (!isPy && ch === "/" && next === "*") {
        blockCommentDepth = 1;
        j += 2;
        continue;
      }
      if (isPy && (line.startsWith('"""', j) || line.startsWith("'''", j))) {
        stringQuote = line.slice(j, j + 3);
        j += 3;
        continue;
      }
      if (isRust) {
        const rawOpen = matchRustRawStringOpen(line, j);
        if (rawOpen !== undefined) {
          rawRustHashes = rawOpen.hashes;
          j = rawOpen.quoteIdx + 1;
          continue;
        }
        if (ch === "'") {
          const charLen = matchRustCharLiteralLength(line, j);
          j += charLen > 0 ? charLen : 1;
          continue;
        }
      }
      if (isCs && ch === "@" && next === '"') {
        stringQuote = '@"';
        j += 2;
        continue;
      }
      if (ch === '"' || ch === "'" || (isTs && ch === "`")) {
        stringQuote = ch;
        j++;
        continue;
      }

      if (ch === "(" || ch === "[" || ch === "{") {
        attrDepth++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        if (attrDepth > 0) {
          attrDepth--;
          if (attrDepth === 0) {
            return j + 1;
          }
        }
      }
      j++;
    }
    if ((stringQuote === '"' || stringQuote === "'") && !isRust) {
      stringQuote = undefined;
    }
    return -1;
  };

  // Consume chained `.ident`, TS `<...>` generic type arguments, and `(...)`/`[...]`
  // call/index groups belonging to a decorator, re-entering `inAttr` when unclosed.
  const consumeDecoratorChain = (line: string, startCol: number): number => {
    let p = startCol;
    while (p < line.length) {
      if (line[p] === ".") {
        p++;
        while (p < line.length && identCharRe.test(line[p])) {
          p++;
        }
        continue;
      }
      if (isTs && line[p] === "<") {
        attrDepth = 1;
        const afterAngle = scanAngleBalance(line, p + 1);
        if (afterAngle < 0) {
          inAttr = true;
          inDecoratorAttr = true;
          inAngleAttr = true;
          return -1;
        }
        p = afterAngle;
        continue;
      }
      if (line[p] === "(" || line[p] === "[") {
        attrDepth = 1;
        const afterGroup = scanAttrBalance(line, p + 1);
        if (afterGroup < 0) {
          inAttr = true;
          inDecoratorAttr = true;
          inAngleAttr = false;
          return -1;
        }
        p = afterGroup;
        continue;
      }
      break;
    }
    return p;
  };

  for (let i = startLine0; i <= limit; i++) {
    const line = lines[i];
    let pos = 0;

    if (inAttr) {
      const afterClose = inAngleAttr ? scanAngleBalance(line, 0) : scanAttrBalance(line, 0);
      if (afterClose < 0) {
        continue;
      }
      const wasDecorator = inDecoratorAttr;
      inAttr = false;
      inDecoratorAttr = false;
      inAngleAttr = false;
      pos = afterClose;
      if (wasDecorator) {
        const afterChain = consumeDecoratorChain(line, pos);
        if (afterChain < 0) {
          continue;
        }
        pos = afterChain;
      }
    }

    if (blockCommentDepth > 0) {
      let j = pos;
      while (j < line.length && blockCommentDepth > 0) {
        if (isRust && line[j] === "/" && line[j + 1] === "*") {
          blockCommentDepth++;
          j += 2;
        } else if (line[j] === "*" && line[j + 1] === "/") {
          blockCommentDepth--;
          j += 2;
        } else {
          j++;
        }
      }
      if (blockCommentDepth > 0) {
        continue;
      }
      pos = j;
    }

    const firstNonWs = line.search(/\S/);
    if (firstNonWs < 0) {
      continue;
    }
    if (pos < firstNonWs) {
      pos = firstNonWs;
    }

    let lineConsumed = false;
    while (pos < line.length) {
      while (pos < line.length && /\s/.test(line[pos])) {
        pos++;
      }
      if (pos >= line.length) {
        lineConsumed = true;
        break;
      }

      if (isPy) {
        if (line[pos] === "#") {
          lineConsumed = true;
          break;
        }
        if (line[pos] === "@") {
          let p = pos + 1;
          while (p < line.length && identCharRe.test(line[p])) {
            p++;
          }
          consumeDecoratorChain(line, p);
          // Python syntax forbids putting `def`/`class` on the same line as `@decorator`.
          lineConsumed = true;
          break;
        }
        return i;
      }

      if (line[pos] === "/" && line[pos + 1] === "/") {
        lineConsumed = true;
        break;
      }
      if (line[pos] === "/" && line[pos + 1] === "*") {
        blockCommentDepth = 1;
        let j = pos + 2;
        while (j < line.length && blockCommentDepth > 0) {
          if (isRust && line[j] === "/" && line[j + 1] === "*") {
            blockCommentDepth++;
            j += 2;
          } else if (line[j] === "*" && line[j + 1] === "/") {
            blockCommentDepth--;
            j += 2;
          } else {
            j++;
          }
        }
        if (blockCommentDepth > 0) {
          lineConsumed = true;
          break;
        }
        pos = j;
        continue;
      }
      if (pos === firstNonWs && line[pos] === "*") {
        // Distinguish JSDoc/block-comment continuations (`* doc`, `*`, `*/`) from
        // TypeScript generator method heads (`*streamItems()`, `*[Symbol.iterator]()`).
        const nextCh = line[pos + 1];
        if (nextCh === "/") {
          pos += 2;
          continue;
        }
        if (nextCh === undefined || /\s/.test(nextCh)) {
          lineConsumed = true;
          break;
        }
      }
      if (isRust && line[pos] === "#" && line[pos + 1] === "[") {
        attrDepth = 1;
        const after = scanAttrBalance(line, pos + 2);
        if (after < 0) {
          inAttr = true;
          inDecoratorAttr = false;
          inAngleAttr = false;
          lineConsumed = true;
          break;
        }
        pos = after;
        continue;
      }
      if (isCs && line[pos] === "[") {
        attrDepth = 1;
        const after = scanAttrBalance(line, pos + 1);
        if (after < 0) {
          inAttr = true;
          inDecoratorAttr = false;
          inAngleAttr = false;
          lineConsumed = true;
          break;
        }
        pos = after;
        continue;
      }
      if (isTs && line[pos] === "@") {
        let p = pos + 1;
        while (p < line.length && identCharRe.test(line[p])) {
          p++;
        }
        const afterChain = consumeDecoratorChain(line, p);
        if (afterChain < 0) {
          lineConsumed = true;
          break;
        }
        pos = afterChain;
        continue;
      }

      return i;
    }

    if (lineConsumed) {
      continue;
    }
  }
  return startLine0;
}

function parseGoPackageName(lines: readonly string[]): string | undefined {
  for (let i = 0; i < Math.min(lines.length, 60); i++) {
    const m = /^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(lines[i]);
    if (m !== null) {
      return m[1];
    }
  }
  return undefined;
}

/** Lex Rust source forward through `lines[0..defLine0]` (up to `defChar0` on
 *  `defLine0`), tracking the enclosing `{` block stack while ignoring `//`
 *  comments, nested block comments, normal/raw strings, and char literals
 *  (without misreading `'static` lifetimes). */
export function findEnclosingRustContainer(
  lines: readonly string[],
  defLine0: number,
  defChar0 = 0,
): { name: string; kind: OutlineSymbolKind } | undefined {
  if (defLine0 < 0 || defLine0 >= lines.length) {
    return undefined;
  }
  if (defLine0 === 0 && defChar0 <= 0) {
    return undefined;
  }

  const codeLines: string[] = [];
  const braceStack: Array<{ line: number; col: number }> = [];
  let blockCommentDepth = 0;
  let inString = false;
  let rawHashes = -1;

  for (let i = 0; i <= defLine0; i++) {
    const line = lines[i];
    const limitCol = i === defLine0 ? Math.max(0, Math.min(line.length, defChar0)) : line.length;
    const chars: string[] = [];
    let j = 0;

    while (j < limitCol) {
      const ch = line[j];
      const next = j + 1 < limitCol ? line[j + 1] : "";

      if (blockCommentDepth > 0) {
        if (ch === "/" && next === "*") {
          blockCommentDepth++;
          chars.push(" ", " ");
          j += 2;
        } else if (ch === "*" && next === "/") {
          blockCommentDepth--;
          chars.push(" ", " ");
          j += 2;
        } else {
          chars.push(" ");
          j++;
        }
        continue;
      }

      if (rawHashes >= 0) {
        if (ch === '"') {
          let h = 0;
          while (h < rawHashes && j + 1 + h < limitCol && line[j + 1 + h] === "#") {
            h++;
          }
          if (h === rawHashes) {
            rawHashes = -1;
            for (let k = 0; k <= h; k++) {
              chars.push(" ");
            }
            j += 1 + h;
            continue;
          }
        }
        chars.push(" ");
        j++;
        continue;
      }

      if (inString) {
        if (ch === "\\" && j + 1 < limitCol) {
          chars.push(" ", " ");
          j += 2;
          continue;
        }
        if (ch === '"') {
          inString = false;
        }
        chars.push(" ");
        j++;
        continue;
      }

      if (ch === "/" && next === "/") {
        while (j < limitCol) {
          chars.push(" ");
          j++;
        }
        break;
      }

      if (ch === "/" && next === "*") {
        blockCommentDepth = 1;
        chars.push(" ", " ");
        j += 2;
        continue;
      }

      const rawOpen = matchRustRawStringOpen(line, j);
      if (rawOpen !== undefined && rawOpen.quoteIdx < limitCol) {
        rawHashes = rawOpen.hashes;
        while (j <= rawOpen.quoteIdx) {
          chars.push(" ");
          j++;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        chars.push(" ");
        j++;
        continue;
      }

      if (ch === "'") {
        const charLen = matchRustCharLiteralLength(line, j);
        if (charLen > 0 && j + charLen <= limitCol) {
          for (let k = 0; k < charLen; k++) {
            chars.push(" ");
          }
          j += charLen;
          continue;
        }
        chars.push(ch);
        j++;
        continue;
      }

      if (ch === "{") {
        braceStack.push({ line: i, col: j });
      } else if (ch === "}") {
        if (braceStack.length > 0) {
          braceStack.pop();
        }
      }
      chars.push(ch);
      j++;
    }
    codeLines.push(chars.join(""));
  }

  if (braceStack.length === 0) {
    return undefined;
  }

  const open = braceStack[braceStack.length - 1];
  const headerStart = Math.max(0, open.line - MAX_RUST_HEADER_SCAN_LINES);
  const headerLines: string[] = [];
  // Track `[]` and `()` nesting across the backward header scan so semicolons
  // inside array types (`[u8; N]`) or grouped clauses never truncate the header.
  let bracketDepth = 0;
  let parenDepth = 0;

  for (let h = open.line; h >= headerStart; h--) {
    const seg = h === open.line ? codeLines[h].slice(0, open.col) : codeLines[h];
    let lastTerm = -1;
    for (let k = seg.length - 1; k >= 0; k--) {
      const c = seg[k];
      if (c === "]") {
        bracketDepth++;
        continue;
      }
      if (c === "[") {
        if (bracketDepth > 0) {
          bracketDepth--;
        }
        continue;
      }
      if (c === ")") {
        parenDepth++;
        continue;
      }
      if (c === "(") {
        if (parenDepth > 0) {
          parenDepth--;
        }
        continue;
      }
      if (bracketDepth === 0 && parenDepth === 0 && (c === ";" || c === "{" || c === "}")) {
        lastTerm = k;
        break;
      }
    }
    if (lastTerm >= 0) {
      const tail = seg.slice(lastTerm + 1).trim();
      if (tail.length > 0) {
        headerLines.unshift(tail);
      }
      break;
    }
    const trimmed = seg.trim();
    if (trimmed.length > 0) {
      headerLines.unshift(trimmed);
      if (
        bracketDepth === 0 &&
        parenDepth === 0 &&
        /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(?:impl|trait|struct|enum|mod)\b/.test(trimmed)
      ) {
        break;
      }
    }
  }

  const joined = stripLeadingRustAttributes(headerLines.join(" ").trim());
  const implMatch = /^(?:unsafe\s+)?(impl\b[^{]*)/.exec(joined);
  if (implMatch !== null) {
    const implHead = implMatch[1].replace(/\bwhere\b[\s\S]*$/, "").trim();
    const primary = containerAliasesFor(implHead).primary;
    if (primary.length > 0) {
      return { name: primary, kind: "impl" };
    }
  }
  const traitMatch = /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(joined);
  if (traitMatch !== null) {
    return { name: traitMatch[1], kind: "trait" };
  }
  const structMatch = /^(?:pub(?:\s*\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(joined);
  if (structMatch !== null) {
    return { name: structMatch[1], kind: "struct" };
  }
  const enumMatch = /^(?:pub(?:\s*\([^)]*\))?\s+)?enum\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(joined);
  if (enumMatch !== null) {
    return { name: enumMatch[1], kind: "enum" };
  }
  const modMatch = /^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(joined);
  if (modMatch !== null) {
    return { name: modMatch[1], kind: "module" };
  }
  return undefined;
}

export interface PythonEnclosingClassInfo {
  className?: string;
  enclosedByFunction: boolean;
}

/** Walk strictly decreasing indentation levels above `defLine0` to build the
 *  enclosing Python class chain (`OuterClass.InnerClass`) while stopping at any
 *  enclosing `def`/`async def` so nested local functions never inherit an outer
 *  class container. */
export function findEnclosingPythonClass(lines: readonly string[], defLine0: number): PythonEnclosingClassInfo {
  if (defLine0 <= 0 || defLine0 >= lines.length) {
    return { enclosedByFunction: false };
  }
  const indentOf = (s: string): number => {
    let n = 0;
    for (let k = 0; k < s.length; k++) {
      if (s[k] === " ") {
        n += 1;
      } else if (s[k] === "\t") {
        n += 4;
      } else {
        break;
      }
    }
    return n;
  };
  let limitIndent = indentOf(lines[defLine0]);
  if (limitIndent === 0) {
    return { enclosedByFunction: false };
  }

  // Pre-scan triple-quoted strings so unindented lines inside docstrings or
  // multi-line string literals never spoof or truncate enclosing classes.
  const startedInTriple: boolean[] = new Array(defLine0).fill(false);
  let tripleQuote: '"""' | "'''" | undefined;
  let singleQuote: '"' | "'" | undefined;
  for (let i = 0; i < defLine0; i++) {
    startedInTriple[i] = tripleQuote !== undefined || singleQuote !== undefined;
    const line = lines[i];
    let j = 0;
    while (j < line.length) {
      const ch = line[j];
      if (tripleQuote !== undefined) {
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (line.startsWith(tripleQuote, j)) {
          tripleQuote = undefined;
          j += 3;
          continue;
        }
        j++;
        continue;
      }
      if (singleQuote !== undefined) {
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === singleQuote) {
          singleQuote = undefined;
        }
        j++;
        continue;
      }
      if (ch === "#") {
        break;
      }
      if (line.startsWith('"""', j)) {
        tripleQuote = '"""';
        j += 3;
        continue;
      }
      if (line.startsWith("'''", j)) {
        tripleQuote = "'''";
        j += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        singleQuote = ch;
        j++;
        continue;
      }
      j++;
    }
    // Single-quoted strings only continue to the next line on a trailing backslash.
    if (singleQuote !== undefined && j <= line.length) {
      singleQuote = undefined;
    }
  }

  const classes: string[] = [];
  let enclosedByFunction = false;
  for (let i = defLine0 - 1; i >= 0; i--) {
    if (startedInTriple[i]) {
      continue;
    }
    const cur = lines[i];
    const trimmed = cur.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const curIndent = indentOf(cur);
    if (curIndent < limitIndent) {
      // Closing delimiter lines (e.g. `) -> int:` of a multi-line `def` header)
      // sit at the header's indent; skip tightening `limitIndent` so the `def`
      // or `class` header line above them is still inspected.
      if (/^[)\]}]/.test(trimmed)) {
        continue;
      }
      limitIndent = curIndent;
      if (/^(?:async\s+)?def\s+/.test(trimmed)) {
        enclosedByFunction = true;
        break;
      }
      const clsMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
      if (clsMatch !== null) {
        classes.unshift(clsMatch[1]);
      }
      if (limitIndent === 0) {
        break;
      }
    }
  }
  return {
    ...(classes.length > 0 ? { className: classes.join(".") } : {}),
    enclosedByFunction,
  };
}

export function clampSignature(sig: string, maxChars = MAX_FIND_SIGNATURE_CHARS): string {
  const singleLine = sig.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) {
    return singleLine;
  }
  let end = maxChars - 3;
  if (end > 0) {
    const code = singleLine.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return `${singleLine.slice(0, Math.max(0, end)).trimEnd()}...`;
}

function hasKindModifier(rawMods: unknown, token: string): boolean {
  if (typeof rawMods !== "string" || rawMods.length === 0) {
    return false;
  }
  return rawMods
    .split(/[,\s]+/)
    .some((part) => part.trim().toLowerCase() === token);
}

interface NormalizedNames {
  symbol: string;
  qualifiedName: string;
  parentKind?: OutlineSymbolKind;
  scopePrefixes?: string[];
}

function normalizeSymbolNames(opts: {
  languageId: string;
  rawName: string;
  lspKind: number;
  rawContainer: string;
  rawContainerKind: string;
  lines: readonly string[];
  diskText: string;
  defLine0: number;
  defChar0: number;
  fileStem: string;
}): NormalizedNames {
  const { languageId, rawName, lspKind, rawContainer, rawContainerKind, lines, diskText, defLine0, defChar0, fileStem } = opts;
  const trimmedName = rawName.trim();

  if (isTsLike(languageId)) {
    const symbol = trimmedName;
    const usableContainer =
      rawContainer.length > 0 &&
      rawContainerKind !== "script" &&
      rawContainerKind !== "external module name" &&
      !rawContainer.startsWith('"') &&
      !rawContainer.startsWith("'") &&
      !rawContainer.includes("/") &&
      !rawContainer.includes("\\") &&
      rawContainer !== symbol;
    const parentKind: OutlineSymbolKind | undefined =
      usableContainer
        ? rawContainerKind === "class" || rawContainerKind === "local class"
          ? "class"
          : rawContainerKind === "interface"
            ? "interface"
            : rawContainerKind === "enum"
              ? "enum"
              : rawContainerKind === "module"
                ? "module"
                : undefined
        : undefined;
    return {
      symbol,
      qualifiedName: usableContainer ? `${rawContainer}.${symbol}` : symbol,
      ...(parentKind !== undefined ? { parentKind } : {}),
    };
  }

  if (languageId === "rust") {
    const parts = trimmedName.split("::");
    const symbol = parts[parts.length - 1] || trimmedName;
    const enclosing = findEnclosingRustContainer(lines, defLine0, defChar0);
    if (enclosing !== undefined) {
      return {
        symbol,
        qualifiedName: `${enclosing.name}::${symbol}`,
        parentKind: enclosing.kind,
      };
    }
    if ((lspKind === 6 || /^impl\b/.test(rawContainer)) && rawContainer.length > 0 && rawContainer !== fileStem) {
      const primary = containerAliasesFor(rawContainer.replace(/\bwhere\b[\s\S]*$/, "").trim()).primary;
      if (primary.length > 0 && primary !== symbol && primary !== fileStem) {
        return {
          symbol,
          qualifiedName: `${primary}::${symbol}`,
          parentKind: "impl",
        };
      }
    }
    return { symbol, qualifiedName: symbol };
  }

  if (languageId === "go") {
    // Handle `table.(*Table).Size`, `(*Table).Size`, `(Table).Size`
    const recvMatch = /^(?:.+\.)?\(\s*\*?\s*([^)]+)\s*\)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmedName);
    if (recvMatch !== null) {
      const receiver = containerAliasesFor(recvMatch[1]).primary;
      const symbol = recvMatch[2];
      return {
        symbol,
        qualifiedName: receiver.length > 0 ? `${receiver}.${symbol}` : symbol,
        parentKind: "struct",
      };
    }

    const pkg = parseGoPackageName(lines);
    const containerTail = rawContainer.includes("/") ? rawContainer.slice(rawContainer.lastIndexOf("/") + 1) : rawContainer;
    let stripped = trimmedName;
    if (pkg !== undefined && stripped.startsWith(`${pkg}.`)) {
      stripped = stripped.slice(pkg.length + 1);
    } else if (containerTail.length > 0 && stripped.startsWith(`${containerTail}.`)) {
      stripped = stripped.slice(containerTail.length + 1);
    }

    if (stripped.includes(".")) {
      const dotParts = stripped.split(".");
      const symbol = dotParts[dotParts.length - 1];
      return {
        symbol,
        qualifiedName: stripped,
        parentKind: "struct",
      };
    }

    // Check disk line for a receiver method declaration `func (t *Table) Size()`.
    const headLine = (lines[defLine0] ?? "").trim();
    const diskRecv = /^func\s*\([^)]*?\*?\s*([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
      headLine,
    );
    if (diskRecv !== null && diskRecv[2] === stripped) {
      return {
        symbol: stripped,
        qualifiedName: `${diskRecv[1]}.${stripped}`,
        parentKind: "struct",
      };
    }

    if (lspKind === 8 && rawContainer.length > 0 && rawContainer !== pkg && !rawContainer.includes("/")) {
      return {
        symbol: stripped,
        qualifiedName: `${rawContainer}.${stripped}`,
        parentKind: "struct",
      };
    }

    return { symbol: stripped, qualifiedName: stripped };
  }

  if (languageId === "python") {
    const dotParts = trimmedName.split(".");
    const symbol = dotParts[dotParts.length - 1] || trimmedName;
    const pyCtx = findEnclosingPythonClass(lines, defLine0);
    if (pyCtx.className !== undefined) {
      return {
        symbol,
        qualifiedName: `${pyCtx.className}.${symbol}`,
        parentKind: "class",
      };
    }
    if (pyCtx.enclosedByFunction) {
      return { symbol, qualifiedName: symbol };
    }
    if ((lspKind === 6 || lspKind === 9) && rawContainer.length > 0 && rawContainer !== fileStem && !rawContainer.includes(".")) {
      return {
        symbol,
        qualifiedName: `${rawContainer}.${symbol}`,
        parentKind: "class",
      };
    }
    return { symbol, qualifiedName: symbol };
  }

  if (languageId === "csharp") {
    const parsedCs = parseCSharpDocSymbolName(trimmedName);
    const symbol = parsedCs.bareName || trimmedName;
    const diskInfo = inspectCSharpTypeAtLine(diskText, defLine0, symbol);
    const scopePrefixes = diskInfo.namespace.length > 0 ? [diskInfo.namespace] : undefined;
    if (diskInfo.outerTypes.length > 0) {
      return {
        symbol,
        qualifiedName: `${diskInfo.outerTypes.join(".")}.${symbol}`,
        parentKind: "class",
        ...(scopePrefixes !== undefined ? { scopePrefixes } : {}),
      };
    }
    let container = parseRoslynContainerName(rawContainer);
    if (container.length > 0 && diskInfo.namespace.length > 0) {
      if (container === diskInfo.namespace) {
        container = "";
      } else if (container.startsWith(`${diskInfo.namespace}.`)) {
        container = container.slice(diskInfo.namespace.length + 1);
      }
    }
    if (container.length > 0 && container !== symbol) {
      return {
        symbol,
        qualifiedName: `${container}.${symbol}`,
        parentKind: "class",
        ...(scopePrefixes !== undefined ? { scopePrefixes } : {}),
      };
    }
    return {
      symbol,
      qualifiedName: symbol,
      ...(scopePrefixes !== undefined ? { scopePrefixes } : {}),
    };
  }

  return { symbol: trimmedName, qualifiedName: trimmedName };
}

function computeFindExported(opts: {
  languageId: string;
  symbol: string;
  hasContainer: boolean;
  parentKind?: OutlineSymbolKind;
  headLine: string;
  kindModifiers?: unknown;
  tsExplicitExports?: ReadonlySet<string>;
  pyDunderAll?: ReadonlySet<string>;
}): boolean {
  const { languageId, symbol, hasContainer, parentKind, headLine, kindModifiers, tsExplicitExports, pyDunderAll } = opts;

  if (languageId === "go") {
    return /^[\p{Lu}]/u.test(symbol);
  }
  if (languageId === "rust") {
    if (parentKind === "trait" || parentKind === "enum") {
      return true;
    }
    return /^pub(?:\s*\([^)]*\))?\b/.test(stripLeadingRustAttributes(headLine));
  }
  if (isTsLike(languageId)) {
    const trimmed = stripLeadingTsDecorators(headLine);
    if (hasContainer && parentKind !== "module") {
      if (/^(?:private\b|#)/.test(trimmed) || symbol.startsWith("#")) {
        return false;
      }
      return true;
    }
    return (
      /^export\b/.test(trimmed) ||
      /^(?:module\.)?exports\b/.test(trimmed) ||
      (tsExplicitExports?.has(symbol) ?? false) ||
      hasKindModifier(kindModifiers, "export")
    );
  }
  if (languageId === "python") {
    if (hasContainer) {
      if (symbol.startsWith("__") && symbol.endsWith("__") && symbol.length > 4) {
        return true;
      }
      return !symbol.startsWith("_");
    }
    if (pyDunderAll !== undefined) {
      return pyDunderAll.has(symbol);
    }
    return !symbol.startsWith("_");
  }
  if (languageId === "csharp") {
    return isCSharpExported(
      headLine,
      hasContainer && parentKind !== undefined ? { kind: parentKind, exported: true } : undefined,
    );
  }
  return true;
}

export interface NormalizeSymbolsOptions {
  query: string;
  rawItems: readonly unknown[];
  extractorLanguageId: string;
  workspaceRoot: string;
  /** Optional explicit canonical language filter (e.g. `"javascript"` or `"typescript"`). */
  filterLanguageId?: string;
  kindFilter?: ReadonlySet<OutlineSymbolKind>;
  fileFilter?: string;
  /** Injectable disk helpers for pure unit tests. */
  fileExists?: (absPath: string) => boolean;
  readText?: (absPath: string) => string | undefined;
}

interface CachedFileData {
  text: string;
  lines: string[];
  tsExplicitExports?: Set<string>;
  pyDunderAll?: Set<string>;
}

function splitDepthZeroCommas(inner: string): string[] {
  const parts: string[] = [];
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0) angle -= 1;
    else if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "," && angle === 0 && paren === 0 && bracket === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));
  return parts;
}

const CSHARP_PARAM_MODIFIERS_ONLY_RE =
  /^(?:this|params|scoped|ref|out|in|readonly)(?:\s+(?:this|params|scoped|ref|out|in|readonly))*$/;

function stripTrailingCSharpParamName(param: string): string {
  // Drop default value (`= expr`) at depth 0 first.
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let eqIdx = -1;
  for (let i = 0; i < param.length; i++) {
    const ch = param[i];
    if (ch === "<") angle += 1;
    else if (ch === ">" && angle > 0) angle -= 1;
    else if (ch === "(") paren += 1;
    else if (ch === ")" && paren > 0) paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]" && bracket > 0) bracket -= 1;
    else if (ch === "=" && angle === 0 && paren === 0 && bracket === 0) {
      eqIdx = i;
      break;
    }
  }
  let cleaned = (eqIdx >= 0 ? param.slice(0, eqIdx) : param).trim();
  cleaned = cleaned.replace(/^(?:this|params|scoped)\s+/, "");
  const nameTail = /\s+@?[A-Za-z_][A-Za-z0-9_]*$/.exec(cleaned);
  if (nameTail !== null) {
    const prefix = cleaned.slice(0, nameTail.index).trim();
    if (!CSHARP_PARAM_MODIFIERS_ONLY_RE.test(prefix)) {
      cleaned = prefix;
    }
  }
  return normalizeCSharpParamList(`(${cleaned})`).slice(1, -1);
}

function extractCSharpParamTypesFromList(rawParams: string): string {
  const trimmed = rawParams.trim();
  const open = trimmed.indexOf("(");
  const close = trimmed.lastIndexOf(")");
  if (open < 0 || close <= open) {
    return "";
  }
  const inner = trimmed.slice(open + 1, close).trim();
  if (inner.length === 0) {
    return "()";
  }
  return `(${splitDepthZeroCommas(inner).map(stripTrailingCSharpParamName).join(", ")})`;
}

function extractCSharpSigParamAndGenericInfo(
  rawSig: string,
  symbol: string,
): { paramList?: string; typeParams?: string } {
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}\\b`, "g");
  let fallback: { paramList?: string; typeParams?: string } | undefined;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawSig)) !== null) {
    let pos = m.index + m[0].length;
    while (pos < rawSig.length && (rawSig[pos] === " " || rawSig[pos] === "\t")) {
      pos += 1;
    }
    if (rawSig[pos] !== "<" && rawSig[pos] !== "(") {
      continue;
    }
    let typeParams: string | undefined;
    if (rawSig[pos] === "<") {
      let angle = 1;
      let j = pos + 1;
      while (j < rawSig.length && angle > 0) {
        if (rawSig[j] === "<") angle += 1;
        else if (rawSig[j] === ">") angle -= 1;
        j += 1;
      }
      if (angle === 0) {
        typeParams = rawSig.slice(pos, j);
        pos = j;
        while (pos < rawSig.length && (rawSig[pos] === " " || rawSig[pos] === "\t")) {
          pos += 1;
        }
      }
    }
    let paramList: string | undefined;
    if (rawSig[pos] === "(") {
      let paren = 1;
      let j = pos + 1;
      while (j < rawSig.length && paren > 0) {
        if (rawSig[j] === "(") paren += 1;
        else if (rawSig[j] === ")") paren -= 1;
        j += 1;
      }
      if (paren === 0) {
        paramList = rawSig.slice(pos, j);
      }
    }
    if (paramList !== undefined) {
      return {
        paramList,
        ...(typeParams !== undefined ? { typeParams } : {}),
      };
    }
    if (typeParams !== undefined && fallback === undefined) {
      fallback = { typeParams };
    }
  }
  return fallback ?? {};
}

function findGoModImportPath(
  fileDir: string,
  canonWs: string,
  readText: (file: string) => string | undefined,
  cache: Map<string, { modPath: string; modDir: string } | null>,
): string | undefined {
  let cur = path.resolve(fileDir);
  const visited: string[] = [];
  let found: { modPath: string; modDir: string } | null = null;
  while (cur.startsWith(canonWs) || cur === canonWs) {
    if (cache.has(cur)) {
      found = cache.get(cur) ?? null;
      break;
    }
    visited.push(cur);
    const goModText = readText(path.join(cur, "go.mod"));
    if (goModText !== undefined) {
      const m = /^module\s+(\S+)/m.exec(goModText);
      if (m !== null && m[1].length > 0) {
        found = { modPath: m[1].replace(/^"(.*)"$/, "$1"), modDir: cur };
        break;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur || !isInsideWorkspace(parent, canonWs)) {
      break;
    }
    cur = parent;
  }
  for (const d of visited) {
    cache.set(d, found);
  }
  if (found === null) {
    return undefined;
  }
  const relDir = path.relative(found.modDir, fileDir).replace(/\\/g, "/");
  return relDir.length > 0 && relDir !== "." ? `${found.modPath}/${relDir}` : found.modPath;
}

/** Normalize raw LSP `workspace/symbol` results from one language extractor into
 *  filtered, ranked candidates strictly bounded to `workspaceRoot`. */
export function normalizeWorkspaceSymbols(opts: NormalizeSymbolsOptions): RankedFindCandidate[] {
  const canonWs = canonicalRoot(opts.workspaceRoot);
  const fileExists = opts.fileExists ?? defaultFileExists;
  const readText = opts.readText ?? defaultReadText;
  const normFileFilter =
    opts.fileFilter !== undefined ? normalizeFindFileFilter(opts.fileFilter, canonWs) : "";

  const fileCache = new Map<string, CachedFileData | undefined>();
  const rustCfgTestCache = new Map<string, LineSpan0[]>();
  const csharpTestSpanCache = new Map<string, LineSpan0[]>();
  const goModCache = new Map<string, { modPath: string; modDir: string } | null>();
  const parsedCsQuery = parseCSharpDocSymbolName(extractFindQueryTerm(opts.query).leafName);

  const loadFile = (canonFile: string, lang: string): CachedFileData | undefined => {
    if (fileCache.has(canonFile)) {
      return fileCache.get(canonFile);
    }
    const text = readText(canonFile);
    if (text === undefined) {
      fileCache.set(canonFile, undefined);
      return undefined;
    }
    const lines = splitDiskLines(text);
    const data: CachedFileData = {
      text,
      lines,
      ...(isTsLike(lang) ? { tsExplicitExports: extractTsExplicitExports(lines) } : {}),
      ...(lang === "python" ? { pyDunderAll: extractPythonDunderAll(lines) } : {}),
    };
    fileCache.set(canonFile, data);
    return data;
  };

  const out: RankedFindCandidate[] = [];
  for (const raw of opts.rawItems) {
    if (raw === null || typeof raw !== "object") {
      continue;
    }
    const item = raw as RawWorkspaceSymbol;
    if (typeof item.name !== "string" || item.name.trim().length === 0) {
      continue;
    }
    const loc = resolveWorkspaceFindUri(item.location?.uri, canonWs, fileExists);
    if (loc === undefined) {
      continue;
    }
    if (normFileFilter.length > 0 && !matchesFindFileFilter(loc.relPath, normFileFilter)) {
      continue;
    }
    const entryLang = canonicalFindLanguage(loc.canonFile, opts.extractorLanguageId);
    if (opts.filterLanguageId !== undefined && entryLang !== opts.filterLanguageId) {
      continue;
    }
    const fileData = loadFile(loc.canonFile, entryLang);
    if (fileData === undefined || fileData.lines.length === 0) {
      continue;
    }
    const startLineRaw = item.location?.range?.start?.line;
    const startCharRaw = item.location?.range?.start?.character;
    const endLineRaw = item.location?.range?.end?.line;
    const endCharRaw = item.location?.range?.end?.character;
    const hasStartChar =
      typeof startCharRaw === "number" && Number.isFinite(startCharRaw) && startCharRaw >= 0;
    const hasEndChar =
      typeof endCharRaw === "number" && Number.isFinite(endCharRaw) && endCharRaw >= 0;
    const rawStart0 = typeof startLineRaw === "number" && Number.isFinite(startLineRaw) ? Math.floor(startLineRaw) : 0;
    const rawStartChar0 = hasStartChar ? Math.floor(startCharRaw) : 0;
    const rawEnd0 =
      typeof endLineRaw === "number" && Number.isFinite(endLineRaw)
        ? Math.max(rawStart0, Math.floor(endLineRaw))
        : rawStart0;
    const defLine0 = adjustDeclarationLine0(fileData.lines, rawStart0, rawEnd0, entryLang);
    const adjustedLine = defLine0 !== rawStart0;
    const defChar0 = adjustedLine ? 0 : rawStartChar0;
    const defLineLen = (fileData.lines[defLine0] ?? "").length;
    let defStartChar0: number | undefined;
    let defEndChar0: number | undefined;
    if (!adjustedLine && hasStartChar) {
      defStartChar0 = rawStartChar0;
      if (rawEnd0 > defLine0) {
        defEndChar0 = Math.max(rawStartChar0 + 1, defLineLen);
      } else if (hasEndChar) {
        defEndChar0 = Math.max(rawStartChar0, Math.floor(endCharRaw));
      }
    }
    const headLine = (fileData.lines[defLine0] ?? "").trim();

    // Never surface plain import / `from ... import` / `use` statements as symbol definitions.
    if (isImportDeclarationLine(headLine, entryLang)) {
      continue;
    }

    const lspKind = typeof item.kind === "number" ? item.kind : 0;
    const rawContainer = typeof item.containerName === "string" ? item.containerName.trim() : "";
    const rawContainerKind = typeof item.containerKind === "string" ? item.containerKind.trim() : "";
    const fileStem = path.basename(loc.canonFile, path.extname(loc.canonFile));

    const { symbol, qualifiedName, parentKind, scopePrefixes: csScopePrefixes } = normalizeSymbolNames({
      languageId: entryLang,
      rawName: item.name,
      lspKind,
      rawContainer,
      rawContainerKind,
      lines: fileData.lines,
      diskText: fileData.text,
      defLine0,
      defChar0,
      fileStem,
    });

    let scopePrefixes = csScopePrefixes;
    if (entryLang === "go") {
      const goPrefixes: string[] = [];
      const pkg = parseGoPackageClause(fileData.text);
      if (pkg !== undefined && pkg.length > 0) {
        goPrefixes.push(pkg);
      }
      const fileDir = path.dirname(loc.canonFile);
      const modImport = findGoModImportPath(fileDir, canonWs, readText, goModCache);
      if (modImport !== undefined && !goPrefixes.includes(modImport)) {
        goPrefixes.push(modImport);
      }
      const relDir = path.relative(canonWs, fileDir).replace(/\\/g, "/");
      if (relDir.length > 0 && relDir !== "." && !goPrefixes.includes(relDir)) {
        goPrefixes.push(relDir);
      }
      if (goPrefixes.length > 0) {
        scopePrefixes = goPrefixes;
      }
    }

    const matchTier = computeFindMatchTier(opts.query, symbol, qualifiedName, scopePrefixes);
    if (matchTier === null) {
      continue;
    }

    const endLine0 = Math.max(defLine0, Math.min(fileData.lines.length - 1, rawEnd0));
    const kind = mapOutlineSymbolKind({
      lspKind,
      kindScheme: "lsp",
      rawName: item.name,
      bareName: symbol,
      lines: fileData.lines,
      defLine0,
      rangeStartLine0: defLine0,
      rangeEndLine0: endLine0,
      languageId: entryLang,
      ...(parentKind !== undefined ? { parentKind } : {}),
    });

    if (kind === "import") {
      continue;
    }
    if (opts.kindFilter !== undefined && !opts.kindFilter.has(kind)) {
      continue;
    }

    const sigEndLine0 = CONTAINER_OR_CALLABLE_KINDS.has(kind)
      ? Math.max(endLine0, Math.min(fileData.lines.length - 1, defLine0 + 16))
      : endLine0;
    const rawSig = extractCompactSignature(fileData.lines, defLine0, sigEndLine0, kind, entryLang, symbol);
    const signature = clampSignature(rawSig, MAX_FIND_SIGNATURE_CHARS);

    // Enforce explicit C# overload parameter lists and generic type arity when
    // requested in the query (e.g. `Service.Process(BogusType)` or `Box<T, U>`).
    if (
      entryLang === "csharp" &&
      (parsedCsQuery.paramList !== undefined || parsedCsQuery.typeParams !== undefined)
    ) {
      const rawNameInfo = parseCSharpDocSymbolName(item.name.trim());
      const sigInfo = extractCSharpSigParamAndGenericInfo(rawSig, symbol);
      if (parsedCsQuery.paramList !== undefined) {
        const wantParams = extractCSharpParamTypesFromList(parsedCsQuery.paramList);
        const candRawParams = rawNameInfo.paramList ?? sigInfo.paramList;
        if (candRawParams === undefined) {
          continue;
        }
        const candParams = extractCSharpParamTypesFromList(candRawParams);
        if (candParams !== wantParams) {
          continue;
        }
      }
      if (parsedCsQuery.typeParams !== undefined) {
        const wantArity = csharpTypeParamArity(parsedCsQuery.typeParams);
        const candTypeParams = rawNameInfo.typeParams ?? sigInfo.typeParams;
        const candArity = candTypeParams !== undefined ? csharpTypeParamArity(candTypeParams) : 0;
        if (candArity !== wantArity) {
          continue;
        }
      }
    }

    const isTest = isTestReferenceSite({
      languageId: entryLang,
      filePath: loc.canonFile,
      workspaceRoot: canonWs,
      inWorkspace: true,
      lines: fileData.lines,
      line0: defLine0,
      rustCfgTestCache,
      csharpTestSpanCache,
    });

    const exported = computeFindExported({
      languageId: entryLang,
      symbol,
      hasContainer: qualifiedName !== symbol,
      parentKind,
      headLine,
      kindModifiers: item.kindModifiers,
      tsExplicitExports: fileData.tsExplicitExports,
      pyDunderAll: fileData.pyDunderAll,
    });

    out.push({
      entry: {
        symbol,
        qualifiedName,
        kind,
        file: loc.canonFile,
        line: defLine0 + 1,
        languageId: entryLang,
        signature,
        isTest,
        target: `${loc.relPath}::${qualifiedName}`,
      },
      relPath: loc.relPath,
      exported,
      matchTier,
      ...(defStartChar0 !== undefined ? { defStartChar0 } : {}),
      ...(defEndChar0 !== undefined ? { defEndChar0 } : {}),
      adjustedLine,
    });
  }
  return out;
}

/** Deterministic 4-level comparator:
 *  1. Exact bare/qualified match ahead of prefix ahead of substring
 *  2. Production files ahead of test files (`isTest: false` before `true`)
 *  3. Exported/public symbols ahead of private symbols
 *  4. Workspace-relative `file` asc, `line` asc, `qualifiedName` asc, `kind` asc */
export function compareFindCandidates(a: RankedFindCandidate, b: RankedFindCandidate): number {
  if (a.matchTier !== b.matchTier) {
    return a.matchTier - b.matchTier;
  }
  if (a.entry.isTest !== b.entry.isTest) {
    return a.entry.isTest ? 1 : -1;
  }
  if (a.exported !== b.exported) {
    return a.exported ? -1 : 1;
  }
  if (a.relPath !== b.relPath) {
    return a.relPath < b.relPath ? -1 : 1;
  }
  if (a.entry.line !== b.entry.line) {
    return a.entry.line - b.entry.line;
  }
  if (a.entry.qualifiedName !== b.entry.qualifiedName) {
    return a.entry.qualifiedName < b.entry.qualifiedName ? -1 : 1;
  }
  if (a.entry.languageId !== b.entry.languageId) {
    return a.entry.languageId < b.entry.languageId ? -1 : 1;
  }
  if (a.entry.kind !== b.entry.kind) {
    return a.entry.kind < b.entry.kind ? -1 : 1;
  }
  const aConcrete = a.adjustedLine !== true && a.defStartChar0 !== undefined && a.defEndChar0 !== undefined;
  const bConcrete = b.adjustedLine !== true && b.defStartChar0 !== undefined && b.defEndChar0 !== undefined;
  if (aConcrete !== bConcrete) {
    return aConcrete ? -1 : 1;
  }
  if (a.defStartChar0 !== undefined && b.defStartChar0 !== undefined && a.defStartChar0 !== b.defStartChar0) {
    return a.defStartChar0 - b.defStartChar0;
  }
  if (a.defEndChar0 !== undefined && b.defEndChar0 !== undefined && a.defEndChar0 !== b.defEndChar0) {
    return a.defEndChar0 - b.defEndChar0;
  }
  return 0;
}

/** True when two candidates on the same `(file, line)` overlap horizontally on
 *  `defLine0` (or either advanced past leading comments/decorators or has no
 *  recorded horizontal span), indicating they describe the same declaration. */
function spansOverlapOnDefLine(a: RankedFindCandidate, b: RankedFindCandidate): boolean {
  if (
    a.adjustedLine === true ||
    b.adjustedLine === true ||
    a.defStartChar0 === undefined ||
    a.defEndChar0 === undefined ||
    b.defStartChar0 === undefined ||
    b.defEndChar0 === undefined
  ) {
    return true;
  }
  const aStart = a.defStartChar0;
  const aEnd = a.defEndChar0;
  const bStart = b.defStartChar0;
  const bEnd = b.defEndChar0;
  if (aEnd > aStart && bEnd > bStart) {
    return aStart < bEnd && bStart < aEnd;
  }
  if (aEnd === aStart && bEnd === bStart) {
    return aStart === bStart;
  }
  if (aEnd === aStart) {
    return aStart >= bStart && aStart < bEnd;
  }
  return bStart >= aStart && bStart < aEnd;
}

function areFindKindsCompatible(a: OutlineSymbolKind, b: OutlineSymbolKind): boolean {
  if (a === b) {
    return true;
  }
  if ((a === "function" && b === "method") || (a === "method" && b === "function")) {
    return true;
  }
  if ((a === "variable" && b === "field") || (a === "field" && b === "variable")) {
    return true;
  }
  return false;
}

/** Deduplicate candidates by `(canonicalFile, line, qualifiedName, kind)` when
 *  their horizontal spans on `defLine0` overlap (preserving distinct kinds like
 *  TS `interface` + `const` merging and disjoint same-line declarations, while
 *  cleanly collapsing identifier-span `workspace/symbol` and full-span
 *  `documentSymbol` copies of the same declaration). */
export function dedupeAndRankFindCandidates(candidates: readonly RankedFindCandidate[]): RankedFindCandidate[] {
  const byBucket = new Map<string, RankedFindCandidate[]>();
  for (const cand of candidates) {
    const key = `${cand.entry.file}\u0000${cand.entry.line}\u0000${cand.entry.qualifiedName}\u0000${cand.entry.kind}`;
    let bucket = byBucket.get(key);
    if (bucket === undefined) {
      bucket = [cand];
      byBucket.set(key, bucket);
      continue;
    }
    let merged = false;
    for (let i = 0; i < bucket.length; i++) {
      const prev = bucket[i];
      if (!spansOverlapOnDefLine(cand, prev)) {
        continue;
      }
      if (compareFindCandidates(cand, prev) < 0) {
        bucket[i] = cand;
      }
      merged = true;
      break;
    }
    if (!merged) {
      bucket.push(cand);
    }
  }
  const out: RankedFindCandidate[] = [];
  for (const bucket of byBucket.values()) {
    out.push(...bucket);
  }
  return out.sort(compareFindCandidates);
}

const DOC_SYMBOL_NON_CONTAINER_KINDS = new Set([6, 9, 12]); // Method, Constructor, Function

function docSymbolContainerKindName(lspKind: number): string {
  switch (lspKind) {
    case 5:
      return "class";
    case 11:
      return "interface";
    case 10:
      return "enum";
    case 2:
    case 3:
      return "module";
    default:
      return "";
  }
}

/** Flatten raw LSP `textDocument/documentSymbol` results (either hierarchical
 *  `DocumentSymbol[]` or flat `SymbolInformation[]`) into `RawWorkspaceSymbol[]`
 *  anchored to `uri`, preserving enclosing container context for downstream
 *  `normalizeWorkspaceSymbols`. */
export function flattenDocumentSymbolsForFind(
  rawSymbols: unknown,
  uri: string,
  filter?: { leafSubstr?: string; containerHint?: string },
): RawWorkspaceSymbol[] {
  if (!Array.isArray(rawSymbols) || rawSymbols.length === 0) {
    return [];
  }
  const wantLeafLower = filter?.leafSubstr
    ? stripGenericTypeArgsSuffix(stripParamListSuffix(filter.leafSubstr)).toLowerCase()
    : "";
  const hintLower = filter?.containerHint ? filter.containerHint.toLowerCase() : "";
  const out: RawWorkspaceSymbol[] = [];

  const matchesFilter = (name: string, container: string): boolean => {
    const nameLower = name.toLowerCase();
    if (wantLeafLower.length > 0 && !nameLower.includes(wantLeafLower)) {
      return false;
    }
    if (
      hintLower.length > 0 &&
      container.length > 0 &&
      !container.toLowerCase().includes(hintLower) &&
      !nameLower.includes(hintLower)
    ) {
      return false;
    }
    return true;
  };

  const walk = (items: readonly unknown[], containerChain: string, containerKind: string, depth: number): void => {
    if (depth > 8) {
      return;
    }
    for (const raw of items) {
      if (raw === null || typeof raw !== "object") {
        continue;
      }
      const node = raw as Record<string, unknown>;
      const name = typeof node.name === "string" ? node.name.trim() : "";
      if (name.length === 0) {
        continue;
      }
      const kind = typeof node.kind === "number" ? node.kind : 0;

      const loc = node.location as { uri?: unknown; range?: NonNullable<RawWorkspaceSymbol["location"]>["range"] } | undefined;
      if (loc !== undefined && typeof loc === "object" && loc !== null && loc.range !== undefined && !Array.isArray(node.children)) {
        const itemUri = typeof loc.uri === "string" && loc.uri.length > 0 ? loc.uri : uri;
        const rawContainer =
          typeof node.containerName === "string" && node.containerName.trim().length > 0
            ? node.containerName.trim()
            : containerChain;
        if (matchesFilter(name, rawContainer)) {
          out.push({
            name,
            kind,
            containerName: rawContainer,
            ...(containerKind.length > 0 ? { containerKind } : {}),
            location: { uri: itemUri, range: loc.range },
          });
        }
        continue;
      }

      const range = (node.range ?? node.selectionRange) as NonNullable<RawWorkspaceSymbol["location"]>["range"] | undefined;
      if (range !== undefined && matchesFilter(name, containerChain)) {
        out.push({
          name,
          kind,
          containerName: containerChain,
          ...(containerKind.length > 0 ? { containerKind } : {}),
          location: { uri, range },
        });
      }

      if (Array.isArray(node.children) && node.children.length > 0 && !DOC_SYMBOL_NON_CONTAINER_KINDS.has(kind)) {
        const isImplHeader = /^impl\b/.test(name);
        const isPathOrScript = name.includes("/") || name.includes("\\") || name.startsWith('"') || name.startsWith("'");
        let nextContainer = containerChain;
        let nextContainerKind = containerKind;
        if (isImplHeader) {
          nextContainer = name;
          nextContainerKind = "impl";
        } else if (!isPathOrScript) {
          nextContainer = containerChain.length > 0 ? `${containerChain}.${name}` : name;
          nextContainerKind = docSymbolContainerKindName(kind);
        }
        walk(node.children, nextContainer, nextContainerKind, depth + 1);
      }
    }
  };

  walk(rawSymbols, "", "", 0);
  return out;
}

/** Select exact-match workspace candidates for bare-symbol resolution on
 *  `body`, `callers`, and `refs`. Never guesses on prefix/substring distractors.
 *  At the same `(file, line)`, only collapses a shorter name `a` into a longer
 *  name `b` when `b` strictly qualifies `a` (`norm(b) === norm(a)` or
 *  `norm(b).endsWith("." + norm(a))`), their horizontal spans on `defLine0`
 *  overlap (or either advanced past leading comments/decorators), and their
 *  symbol kinds are compatible — preserving disjoint same-line declarations. */
export function selectExactBareCandidates(candidates: readonly RankedFindCandidate[]): FindEntry[] {
  const ranked = dedupeAndRankFindCandidates(candidates);
  const exact = ranked.filter((c) => c.matchTier === 0);
  const byLoc = new Map<string, RankedFindCandidate[]>();
  for (const cand of exact) {
    const locKey = `${cand.entry.file}\u0000${cand.entry.line}`;
    let group = byLoc.get(locKey);
    if (group === undefined) {
      group = [];
      byLoc.set(locKey, group);
    }
    group.push(cand);
  }
  const kept: RankedFindCandidate[] = [];
  for (const group of byLoc.values()) {
    if (group.length === 1) {
      kept.push(group[0]);
      continue;
    }
    const norms = group.map((c) => normalizeQualifierSeparator(c.entry.qualifiedName));
    for (let i = 0; i < group.length; i++) {
      const a = norms[i];
      const candA = group[i];
      let subsumed = false;
      for (let j = 0; j < group.length; j++) {
        if (i === j) {
          continue;
        }
        const b = norms[j];
        const candB = group[j];
        if (!spansOverlapOnDefLine(candA, candB) || !areFindKindsCompatible(candA.entry.kind, candB.entry.kind)) {
          continue;
        }
        if (b.endsWith(`.${a}`) || (b === a && j < i)) {
          subsumed = true;
          break;
        }
      }
      if (!subsumed) {
        kept.push(candA);
      }
    }
  }
  return kept.sort(compareFindCandidates).map((c) => c.entry);
}

/** Determine `FindResult.languageId` from matched entries and optional explicit `--lang`. */
export function resolveFindResultLanguageId(
  entries: readonly FindEntry[],
  explicitLang?: string,
  queriedLanguageCount = 1,
): string {
  const distinct = new Set(entries.map((e) => e.languageId));
  if (distinct.size > 1) {
    return "multi";
  }
  if (distinct.size === 1) {
    return [...distinct][0];
  }
  if (explicitLang !== undefined) {
    return explicitLang;
  }
  return queriedLanguageCount > 1 ? "multi" : "unknown";
}

/** Format one compact `FindEntry` display line using workspace-relative paths. */
export function formatFindEntryLine(entry: FindEntry, workspaceRoot: string): string {
  const rel = findRelPath(entry.file, workspaceRoot);
  return `  ${rel}:${entry.line}  ${entry.kind}  ${entry.signature}  -> ${entry.target}`;
}

/** Append rust-analyzer's `#` all-symbols query modifier when querying Rust
 *  workspace symbols so `only_types` defaults do not hide methods, functions,
 *  constants, and macros behind fuzzy type matches. */
export function rustAllSymbolsQuery(query: string): string {
  if (query.length === 0 || query.endsWith("#") || query.endsWith("*")) {
    return query;
  }
  return `${query}#`;
}

/** Format a single `FindResult` into compact, scannable plain text. */
export function formatFindText(result: FindResult, workspaceRoot: string): string {
  const header = result.truncated
    ? `find "${result.query}" (${result.languageId}, showing ${result.shownMatches} of ${result.totalMatches} matches)`
    : `find "${result.query}" (${result.languageId}, ${result.shownMatches} ${result.shownMatches === 1 ? "match" : "matches"})`;
  const lines = [header];
  for (const entry of result.matches) {
    lines.push(formatFindEntryLine(entry, workspaceRoot));
  }
  if (result.truncated) {
    const omitted = Math.max(0, result.totalMatches - result.shownMatches);
    lines.push(`  ... (${omitted} more ${omitted === 1 ? "match" : "matches"} omitted; narrow with --kind, --file, or --max-results)`);
  }
  return lines.join("\n");
}

/** Format a `BatchFindItem` (either succeeded `FindResult` or compact error line). */
export function formatBatchFindItemText(item: BatchFindItem, workspaceRoot: string): string {
  if (item.ok && item.result !== undefined) {
    return formatFindText(item.result, workspaceRoot);
  }
  const code = item.error?.code ?? "internal";
  const message = item.error?.message ?? "find failed";
  return `find "${item.query}": ${code}: ${message}`;
}

export function formatBatchFindOmittedFooter(omittedCount: number): string {
  if (omittedCount <= 0) {
    return "";
  }
  const noun = omittedCount === 1 ? "query" : "queries";
  return `\n... (+${omittedCount} more ${noun} omitted by --budget; split batch into fewer targets or narrow with --file or --kind)`;
}

/** Format a multi-query batch separated by `\n---\n`, with an optional footer
 *  when trailing queries were omitted by `--budget`. */
export function formatBatchFindText(
  items: readonly BatchFindItem[],
  workspaceRoot: string,
  omittedCount = 0,
): string {
  const body = items.map((item) => formatBatchFindItemText(item, workspaceRoot)).join("\n---\n");
  return omittedCount > 0 ? `${body}${formatBatchFindOmittedFooter(omittedCount)}` : body;
}

function byteBudgetFor(budgetTokens: number): number {
  const tokenBytes = budgetTokens * 4;
  // Keep default (2000 tokens) and nearby budgets strictly below the 9,500 B
  // shell-safe ceiling (well below the 10,240 B agent truncation cliff).
  if (budgetTokens <= 2375) {
    return Math.min(tokenBytes, FIND_SHELL_SAFE_BYTES - 1);
  }
  return tokenBytes;
}

/** Apply `--max-results` and `--budget` (default `2000` tokens -> `< 9,500 B`,
 *  `0` = unlimited) to a single `FindResult`'s ranked matches. */
export function applyFindBudget(opts: {
  query: string;
  languageId: string;
  allMatches: readonly FindEntry[];
  maxResults: number;
  budget: number;
  workspaceRoot: string;
}): FindResult {
  const totalMatches = opts.allMatches.length;
  const capped = opts.allMatches.slice(0, Math.max(1, opts.maxResults));
  if (opts.budget <= 0) {
    return {
      query: opts.query,
      languageId: opts.languageId,
      matches: [...capped],
      totalMatches,
      shownMatches: capped.length,
      truncated: capped.length < totalMatches,
    };
  }

  const maxBytes = byteBudgetFor(opts.budget);
  const kept: FindEntry[] = [];
  for (const entry of capped) {
    const nextKept = [...kept, entry];
    const draft: FindResult = {
      query: opts.query,
      languageId: opts.languageId,
      matches: nextKept,
      totalMatches,
      shownMatches: nextKept.length,
      truncated: nextKept.length < totalMatches,
    };
    const renderedBytes = Buffer.byteLength(`${formatFindText(draft, opts.workspaceRoot)}\n`, "utf8");
    if (renderedBytes <= maxBytes) {
      kept.push(entry);
    } else {
      break;
    }
  }

  // Always preserve at least the top-ranked match unless even 1 match exceeds the hard shell ceiling.
  if (kept.length === 0 && capped.length > 0) {
    const singleDraft: FindResult = {
      query: opts.query,
      languageId: opts.languageId,
      matches: [capped[0]],
      totalMatches,
      shownMatches: 1,
      truncated: totalMatches > 1,
    };
    if (Buffer.byteLength(`${formatFindText(singleDraft, opts.workspaceRoot)}\n`, "utf8") < FIND_SHELL_SAFE_BYTES) {
      kept.push(capped[0]);
    }
  }

  return {
    query: opts.query,
    languageId: opts.languageId,
    matches: kept,
    totalMatches,
    shownMatches: kept.length,
    truncated: kept.length < totalMatches,
  };
}

/** Share a single token budget fairly across a multi-query `c80 find` batch:
 *  when all queries fit at 1 match each, preserve exact query order and expand
 *  extra matches round-robin; when truncation is required, prioritize admitting
 *  resolved (`ok: true`) queries ahead of error items while preserving original
 *  relative query order among admitted items and staying within `maxBytes`. */
export function applyBatchFindBudget(opts: {
  items: readonly BatchFindItem[];
  maxResults: number;
  budget: number;
  workspaceRoot: string;
}): BudgetedBatchFind {
  const totalItems = opts.items.length;
  const anyOk = opts.items.some((item) => item.ok);
  if (totalItems === 0) {
    return { items: [], truncated: false, omittedCount: 0, anyOk: false };
  }
  const maxPerQuery = Math.max(1, opts.maxResults);

  if (opts.budget <= 0) {
    const items = opts.items.map((item) => {
      if (!item.ok || item.result === undefined) {
        return item;
      }
      const sliced = item.result.matches.slice(0, maxPerQuery);
      return {
        ...item,
        result: {
          ...item.result,
          matches: sliced,
          shownMatches: sliced.length,
          truncated: sliced.length < item.result.totalMatches,
        },
      };
    });
    return { items, truncated: false, omittedCount: 0, anyOk };
  }

  const maxBytes = byteBudgetFor(opts.budget);
  const sepBytes = Buffer.byteLength("\n---\n", "utf8");
  const pools = opts.items.map((item) =>
    item.ok && item.result !== undefined ? item.result.matches.slice(0, maxPerQuery) : [],
  );

  const buildItem = (idx: number, count: number): BatchFindItem => {
    const item = opts.items[idx];
    if (!item.ok || item.result === undefined) {
      return item;
    }
    const slice = pools[idx].slice(0, count);
    return {
      ...item,
      result: {
        ...item.result,
        matches: slice,
        shownMatches: slice.length,
        truncated: slice.length < item.result.totalMatches,
      },
    };
  };

  // Every included `ok: true` query with matches needs at least 1 match.
  const minCounts = pools.map((pool) => (pool.length > 0 ? 1 : 0));
  const minItemBytes = opts.items.map((_, idx) =>
    Buffer.byteLength(formatBatchFindItemText(buildItem(idx, minCounts[idx]), opts.workspaceRoot), "utf8"),
  );

  const allMinBytes =
    minItemBytes.reduce((sum, b) => sum + b, 0) + (totalItems - 1) * sepBytes + 1;
  let admittedIndices: number[];
  if (allMinBytes <= maxBytes) {
    admittedIndices = opts.items.map((_, idx) => idx);
  } else {
    // Prioritize resolved queries (with matches, then empty ok) ahead of misses
    // so leading failed queries never crowd out a trailing resolved query.
    const okWithMatches: number[] = [];
    const okEmpty: number[] = [];
    const failed: number[] = [];
    for (let i = 0; i < totalItems; i++) {
      if (opts.items[i].ok) {
        if (pools[i].length > 0) {
          okWithMatches.push(i);
        } else {
          okEmpty.push(i);
        }
      } else {
        failed.push(i);
      }
    }
    const priorityOrder = [...okWithMatches, ...okEmpty, ...failed];
    const picked: number[] = [];
    let pickedOkCount = 0;
    let runningBytes = 0;
    for (const idx of priorityOrder) {
      // Never admit failed misses when resolved queries exist yet none fit at
      // min-match size; let the loop fall through to the compact `firstOkIdx`
      // fallback so `exit 0` (`anyOk: true`) always retains at least one `ok` item.
      if (!opts.items[idx].ok && anyOk && pickedOkCount === 0) {
        break;
      }
      const newLen = picked.length + 1;
      const omitted = totalItems - newLen;
      const footerBytes = omitted > 0 ? Buffer.byteLength(formatBatchFindOmittedFooter(omitted), "utf8") : 0;
      const candidateBytes = runningBytes + minItemBytes[idx] + (newLen - 1) * sepBytes + footerBytes + 1;
      if (candidateBytes <= maxBytes) {
        picked.push(idx);
        runningBytes += minItemBytes[idx];
        if (opts.items[idx].ok) {
          pickedOkCount += 1;
        }
      }
    }
    admittedIndices = picked.sort((a, b) => a - b);
  }

  // Tiny explicit budget (e.g. `--budget 20`): even a single item + footer
  // exceeds `maxBytes`. Keep the first resolved item (else index 0) compactly.
  if (admittedIndices.length === 0) {
    const firstOkIdx = opts.items.findIndex((item) => item.ok);
    const fallbackIdx = firstOkIdx >= 0 ? firstOkIdx : 0;
    const omittedCount = Math.max(0, totalItems - 1);
    const compactKept = buildItem(fallbackIdx, 0);
    return {
      items: [compactKept],
      truncated: true,
      omittedCount,
      anyOk,
    };
  }

  const omittedCount = totalItems - admittedIndices.length;
  const footerBytes = omittedCount > 0 ? Buffer.byteLength(formatBatchFindOmittedFooter(omittedCount), "utf8") : 0;
  const keptCounts: number[] = admittedIndices.map((idx) => minCounts[idx]);
  const curItemBytes: number[] = admittedIndices.map((idx) => minItemBytes[idx]);
  let totalBytes =
    curItemBytes.reduce((sum, b) => sum + b, 0) + (admittedIndices.length - 1) * sepBytes + footerBytes + 1;

  let progress = true;
  while (progress) {
    progress = false;
    for (let pos = 0; pos < admittedIndices.length; pos++) {
      const origIdx = admittedIndices[pos];
      if (keptCounts[pos] >= pools[origIdx].length) {
        continue;
      }
      const nextCount = keptCounts[pos] + 1;
      const nextItemBytes = Buffer.byteLength(
        formatBatchFindItemText(buildItem(origIdx, nextCount), opts.workspaceRoot),
        "utf8",
      );
      const nextTotalBytes = totalBytes - curItemBytes[pos] + nextItemBytes;
      if (nextTotalBytes <= maxBytes) {
        keptCounts[pos] = nextCount;
        curItemBytes[pos] = nextItemBytes;
        totalBytes = nextTotalBytes;
        progress = true;
      }
    }
  }

  const finalItems = admittedIndices.map((origIdx, pos) => buildItem(origIdx, keptCounts[pos]));
  const truncated =
    omittedCount > 0 || admittedIndices.some((origIdx, pos) => keptCounts[pos] < pools[origIdx].length);
  return {
    items: finalItems,
    truncated,
    omittedCount,
    anyOk,
  };
}
