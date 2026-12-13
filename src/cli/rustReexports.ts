/**
 * Shared Rust `pub use` barrel re-export parser and bounded multi-hop resolver.
 *
 * Single source of truth used by `c80 body` (`bodyCore.ts`), `c80 refs`
 * (`refsCore.ts`), and `c80 callers` (`callersCore.ts`) so direct, grouped,
 * nested-group, `pub(crate)`/`pub(super)`/`pub(in ...)`, aliased (`as`),
 * module re-exports, associated-member paths, multi-hop chains, cycle guards,
 * cold sibling `ensureOpen`, and ambiguous barrel refusals behave identically.
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import type { DefinitionLocation, SourceCursor } from "../core/extraction";
import {
  resolveAnySymbolTarget,
  splitQualifiedCallableSpec,
  type AmbiguousCandidate,
  type CallableSpec,
  type DocumentSymbolCapable,
} from "./addressing";
import { canonicalRoot } from "./paths";
import { splitNormalizedLines } from "./verbatimWindows";

export const MAX_REEXPORT_HOPS = 4;

export interface RustReexportOrigin {
  file: string;
  /** 1-based line in the entry re-exporting barrel file. */
  line: number;
}

export interface RustPublicReexportEntry {
  /** Publicly exported symbol name (alias if `as Alias`, else leaf ident). */
  exportedName: string;
  /** Original symbol name in the target module (before any `as Alias`). */
  origName: string;
  /** Full path segments including `origName`, e.g. `["crate", "inner", "Engine"]`. */
  pathSegments: string[];
  /** 0-based line where `pub ... use` starts. */
  stmtStartLine0: number;
  /** 0-based line of the `;` closing the `pub ... use ...;` statement. */
  stmtEndLine0: number;
  /** 0-based exclusive UTF-16 column immediately after the closing `;`. */
  stmtEndChar0: number;
  /** 0-based line of the `origName` identifier token inside the `pub use` statement. */
  tokenLine0: number;
  /** 0-based UTF-16 column of the `origName` identifier token. */
  tokenChar0: number;
}

export interface RustReexportLookupExtractor {
  definition?(cursor: SourceCursor): Promise<DefinitionLocation | undefined>;
  documentSymbols?(uri: string): Promise<unknown>;
  ensureOpen?(uri: string, text?: string): void | Promise<void>;
}

export type RustReexportTargetOutcome<T> =
  | {
      status: "ok";
      value: T;
      /** Resolved canonical symbol name (optional; used for aliased `#[cfg]` re-query). */
      symbol?: string;
      /** True when a `:line` fallback landed on an import/re-export statement. */
      isImport?: boolean;
      /** Verify that `value` actually covers the LSP `definition()` site `(defFile, defLine1)`. */
      coversDefLine?: (defFile: string, defLine1: number) => boolean;
    }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string }
  | { status: "not-found"; message: string };

export type RustReexportHopOutcome<T> =
  | { status: "ok"; value: T; origin: RustReexportOrigin }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string }
  | { status: "not-found" };

// ---------------------------------------------------------------------------
// Lexical helpers for Rust `pub use` parsing
// ---------------------------------------------------------------------------

const RUST_CHAR_LITERAL_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

function buildLineStarts(lines: readonly string[]): number[] {
  const starts: number[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    starts.push(offset);
    offset += lines[i].length + 1;
  }
  return starts;
}

function lineIndexAt(lineStarts: readonly number[], pos: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= pos) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function skipRustString(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === '"') {
      return i + 1;
    }
    i += 1;
  }
  return text.length;
}

function skipRustRawString(text: string, start: number): number {
  const ch = text[start];
  if (ch !== "r" && ch !== "b" && ch !== "c") {
    return -1;
  }
  let p = start;
  if (ch === "b" || ch === "c") {
    if (text[p + 1] === '"') {
      return skipRustString(text, p + 1);
    }
    if (text[p + 1] === "r") {
      p += 2;
    } else {
      return -1;
    }
  } else {
    p += 1;
  }
  let hashes = 0;
  while (text[p] === "#") {
    hashes += 1;
    p += 1;
  }
  if (text[p] !== '"') {
    return -1;
  }
  p += 1;
  const closeMark = '"' + "#".repeat(hashes);
  const closeIdx = text.indexOf(closeMark, p);
  return closeIdx < 0 ? text.length : closeIdx + closeMark.length;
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

function skipRustDelimited(text: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth <= 0) {
        return i + 1;
      }
    }
    i += 1;
  }
  return text.length;
}

function skipRustTrivia(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    break;
  }
  return i;
}

function skipRustAttribute(text: string, hashIdx: number, inner: boolean): number {
  if (text[hashIdx] !== "#") {
    return hashIdx;
  }
  let pos = hashIdx + 1;
  if (inner) {
    pos = skipRustTrivia(text, pos);
    if (text[pos] !== "!") {
      return hashIdx;
    }
    pos += 1;
  }
  pos = skipRustTrivia(text, pos);
  if (text[pos] !== "[") {
    return hashIdx;
  }
  return skipRustDelimited(text, pos, "[", "]");
}

function readRustIdent(text: string, pos: number): { ident: string; start: number; end: number } | undefined {
  let i = pos;
  if (text[i] === "r" && text[i + 1] === "#" && /[A-Za-z_]/.test(text[i + 2] ?? "")) {
    const start = i;
    i += 2;
    let end = i + 1;
    while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
      end += 1;
    }
    return { ident: text.slice(i, end), start, end };
  }
  if (pos >= text.length || !/[A-Za-z_]/.test(text[pos])) {
    return undefined;
  }
  let end = pos + 1;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
    end += 1;
  }
  return { ident: text.slice(pos, end), start: pos, end };
}

function scanRustUseSemi(text: string, start: number): number {
  let braceDepth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth === 0) {
        return -1;
      }
      braceDepth -= 1;
    } else if (ch === ";" && braceDepth === 0) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function parseRustUseTreeEntries(
  text: string,
  startPos: number,
  endPos: number,
  prefix: readonly string[],
  stmtStartLine0: number,
  stmtEndLine0: number,
  stmtEndChar0: number,
  lineStarts: readonly number[],
  out: RustPublicReexportEntry[],
): number {
  let pos = skipRustTrivia(text, startPos);
  if (pos >= endPos) {
    return pos;
  }
  if (text[pos] === ":" && text[pos + 1] === ":") {
    pos = skipRustTrivia(text, pos + 2);
  }
  if (text[pos] === "*") {
    return pos + 1;
  }
  if (text[pos] === "{") {
    pos += 1;
    while (pos < endPos) {
      pos = skipRustTrivia(text, pos);
      if (pos >= endPos || text[pos] === "}") {
        return pos < endPos ? pos + 1 : endPos;
      }
      pos = parseRustUseTreeEntries(
        text,
        pos,
        endPos,
        prefix,
        stmtStartLine0,
        stmtEndLine0,
        stmtEndChar0,
        lineStarts,
        out,
      );
      pos = skipRustTrivia(text, pos);
      if (text[pos] === ",") {
        pos += 1;
      } else if (text[pos] === "}") {
        return pos + 1;
      } else {
        break;
      }
    }
    return pos;
  }

  const segs: Array<{ ident: string; start: number }> = [];
  while (pos < endPos) {
    pos = skipRustTrivia(text, pos);
    const id = readRustIdent(text, pos);
    if (id === undefined) {
      break;
    }
    segs.push({ ident: id.ident, start: id.start });
    pos = skipRustTrivia(text, id.end);
    if (text[pos] === ":" && text[pos + 1] === ":") {
      pos = skipRustTrivia(text, pos + 2);
      if (text[pos] === "{" || text[pos] === "*") {
        const nextPrefix = [...prefix, ...segs.map((s) => s.ident)];
        return parseRustUseTreeEntries(
          text,
          pos,
          endPos,
          nextPrefix,
          stmtStartLine0,
          stmtEndLine0,
          stmtEndChar0,
          lineStarts,
          out,
        );
      }
      continue;
    }
    break;
  }

  if (segs.length === 0) {
    return pos;
  }

  const lastSeg = segs[segs.length - 1];
  let origName = lastSeg.ident;
  let tokenOffset = lastSeg.start;
  let fullPath = [...prefix, ...segs.map((s) => s.ident)];
  if (origName === "self") {
    if (fullPath.length < 2) {
      return pos;
    }
    fullPath = fullPath.slice(0, -1);
    origName = fullPath[fullPath.length - 1];
    tokenOffset = segs.length >= 2 ? segs[segs.length - 2].start : lastSeg.start;
  }

  let exportedName = origName;
  const maybeAs = readRustIdent(text, pos);
  if (maybeAs !== undefined && maybeAs.ident === "as") {
    const afterAs = skipRustTrivia(text, maybeAs.end);
    const alias = readRustIdent(text, afterAs);
    if (alias !== undefined) {
      pos = alias.end;
      if (alias.ident === "_") {
        return pos;
      }
      exportedName = alias.ident;
    }
  }

  const tokenLine0 = lineIndexAt(lineStarts, tokenOffset);
  const tokenChar0 = tokenOffset - lineStarts[tokenLine0];
  out.push({
    exportedName,
    origName,
    pathSegments: fullPath,
    stmtStartLine0,
    stmtEndLine0,
    stmtEndChar0,
    tokenLine0,
    tokenChar0,
  });
  return pos;
}

/** Parse top-level Rust public re-exports (`pub use`, `pub(crate) use`,
 *  `pub(super) use`, `pub(in ...) use`, including grouped/nested trees,
 *  `as Alias`, and `#[cfg(...)]`-attributed statements), strictly ignoring
 *  private `use` statements. */
export function parseRustPublicReexports(rawText: string): RustPublicReexportEntry[] {
  const lines = splitNormalizedLines(rawText);
  if (lines.length === 0) {
    return [];
  }
  const text = lines.join("\n");
  const lineStarts = buildLineStarts(lines);
  const out: RustPublicReexportEntry[] = [];
  let braceDepth = 0;
  let atItemStart = true;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        if (braceDepth === 0) atItemStart = false;
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      if (braceDepth === 0) atItemStart = false;
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LITERAL_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        if (braceDepth === 0) atItemStart = false;
        i += m[0].length;
        continue;
      }
    }
    if (ch === "#") {
      const outerEnd = skipRustAttribute(text, i, false);
      if (outerEnd > i) {
        i = outerEnd;
        continue;
      }
      const innerEnd = skipRustAttribute(text, i, true);
      if (innerEnd > i) {
        i = innerEnd;
        continue;
      }
    }
    if (ch === "{") {
      braceDepth += 1;
      atItemStart = false;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0) atItemStart = true;
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (braceDepth === 0) atItemStart = true;
      i += 1;
      continue;
    }
    const id = readRustIdent(text, i);
    if (id !== undefined) {
      if (braceDepth === 0 && atItemStart && id.ident === "pub") {
        let cur = skipRustTrivia(text, id.end);
        if (text[cur] === "(") {
          const visEnd = skipRustDelimited(text, cur, "(", ")");
          cur = skipRustTrivia(text, visEnd);
        }
        const nextTok = readRustIdent(text, cur);
        if (nextTok !== undefined && nextTok.ident === "use") {
          const semi = scanRustUseSemi(text, nextTok.end);
          if (semi >= 0) {
            const stmtStartLine0 = lineIndexAt(lineStarts, i);
            const stmtEndLine0 = lineIndexAt(lineStarts, semi);
            const stmtEndChar0 = semi + 1 - lineStarts[stmtEndLine0];
            parseRustUseTreeEntries(
              text,
              nextTok.end,
              semi,
              [],
              stmtStartLine0,
              stmtEndLine0,
              stmtEndChar0,
              lineStarts,
              out,
            );
            i = semi + 1;
            atItemStart = true;
            continue;
          }
        }
      }
      if (braceDepth === 0) atItemStart = false;
      i = id.end;
      continue;
    }
    if (braceDepth === 0) atItemStart = false;
    i += 1;
  }

  return out;
}

function findNearestRustCrateRoot(filePath: string): string | undefined {
  let dir = path.dirname(canonicalRoot(filePath));
  for (;;) {
    if (fs.existsSync(path.join(dir, "Cargo.toml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function isFileInsideDir(candidateFile: string, dir: string): boolean {
  const rel = path.relative(dir, candidateFile);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Resolve same-crate sibling `.rs` candidate files for a Rust `pub use` path
 *  as a fallback when `definition()` is absent or points back to the barrel. */
export function resolveRustSiblingModuleFiles(
  barrelFile: string,
  pathSegments: readonly string[],
  opts?: { treatLeafAsModule?: boolean },
): string[] {
  const treatLeafAsModule = opts?.treatLeafAsModule === true;
  if (pathSegments.length < (treatLeafAsModule ? 1 : 2)) {
    return [];
  }
  const crateRoot = findNearestRustCrateRoot(barrelFile);
  if (crateRoot === undefined) {
    return [];
  }
  const srcRoot = path.join(crateRoot, "src");
  const baseName = path.basename(barrelFile);
  const barrelDir = path.dirname(barrelFile);
  const moduleDir =
    baseName === "mod.rs" || baseName === "lib.rs" || baseName === "main.rs"
      ? barrelDir
      : path.join(barrelDir, path.basename(barrelFile, ".rs"));

  const modSegs = treatLeafAsModule ? [...pathSegments] : pathSegments.slice(0, -1);
  const rootsAndRels: Array<{ base: string; segs: string[] }> = [];
  if (modSegs[0] === "crate") {
    rootsAndRels.push({ base: srcRoot, segs: modSegs.slice(1) });
  } else if (modSegs[0] === "self") {
    rootsAndRels.push({ base: moduleDir, segs: modSegs.slice(1) });
  } else if (modSegs[0] === "super") {
    // Start at `moduleDir` (not `barrelDir`) so `super::` in a non-`mod.rs`
    // submodule such as `src/shard/barrel.rs` climbs once to `src/shard/`.
    let cur = moduleDir;
    let idx = 0;
    while (idx < modSegs.length && modSegs[idx] === "super") {
      const parent = path.dirname(cur);
      if (parent === cur) {
        break;
      }
      cur = parent;
      idx += 1;
    }
    rootsAndRels.push({ base: cur, segs: modSegs.slice(idx) });
  } else {
    rootsAndRels.push({ base: moduleDir, segs: [...modSegs] });
    if (moduleDir !== srcRoot) {
      rootsAndRels.push({ base: srcRoot, segs: [...modSegs] });
    }
  }

  const canonBarrel = canonicalRoot(barrelFile);
  const out: string[] = [];
  const seen = new Set<string>();
  const tryPush = (candidate: string): void => {
    try {
      if (!fs.statSync(candidate).isFile()) {
        return;
      }
      const canon = canonicalRoot(candidate);
      if (canon === canonBarrel || !isFileInsideDir(canon, crateRoot) || seen.has(canon)) {
        return;
      }
      seen.add(canon);
      out.push(canon);
    } catch {
      // missing candidate
    }
  };

  for (const { base, segs } of rootsAndRels) {
    if (segs.some((s) => s.length === 0 || s === "." || s === ".." || s.includes("/") || s.includes("\\"))) {
      continue;
    }
    const minPrefixLen = treatLeafAsModule ? segs.length : 0;
    for (let len = segs.length; len >= minPrefixLen; len -= 1) {
      if (len === 0) {
        // Include `${base}.rs` for Rust 2018+ parent modules (`src/shard.rs`).
        tryPush(`${base}.rs`);
        tryPush(path.join(base, "lib.rs"));
        tryPush(path.join(base, "main.rs"));
        tryPush(path.join(base, "mod.rs"));
      } else {
        const prefixTarget = path.join(base, ...segs.slice(0, len));
        tryPush(`${prefixTarget}.rs`);
        tryPush(path.join(prefixTarget, "mod.rs"));
      }
    }
  }
  return out;
}

function deriveRustFileModulePath(targetFile: string): { segments: string[]; hasSrcRoot: boolean } {
  const base = path.basename(targetFile);
  if (base === "lib.rs" || base === "main.rs") {
    return { segments: [], hasSrcRoot: true };
  }
  const parts = targetFile
    .replace(/\\/g, "/")
    .split("/")
    .filter((p) => p.length > 0);
  const srcIdx = parts.lastIndexOf("src");
  const hasSrcRoot = srcIdx >= 0;
  const rel = hasSrcRoot ? parts.slice(srcIdx + 1) : base === "mod.rs" ? parts.slice(-2) : parts.slice(-1);
  const segments: string[] = [];
  for (let i = 0; i < rel.length; i += 1) {
    const part = rel[i];
    if (i === rel.length - 1) {
      if (part === "mod.rs") {
        continue;
      }
      const stem = part.endsWith(".rs") ? part.slice(0, -3) : part;
      if (stem.length > 0) {
        segments.push(stem);
      }
    } else if (part.length > 0) {
      segments.push(part);
    }
  }
  return { segments, hasSrcRoot };
}

function isRelativeAnchorFile(
  targetFile: string,
  pathSegments: readonly string[],
  barrelFile: string,
): boolean {
  const canonTarget = canonicalRoot(targetFile);
  const canonBarrel = canonicalRoot(barrelFile);
  if (pathSegments[0] === "self") {
    return canonTarget === canonBarrel;
  }
  if (pathSegments[0] === "super") {
    const baseName = path.basename(canonBarrel);
    const barrelDir = path.dirname(canonBarrel);
    let anchorDir =
      baseName === "mod.rs" || baseName === "lib.rs" || baseName === "main.rs"
        ? barrelDir
        : path.join(barrelDir, path.basename(canonBarrel, ".rs"));
    let idx = 0;
    while (idx < pathSegments.length && pathSegments[idx] === "super") {
      const parent = path.dirname(anchorDir);
      if (parent === anchorDir) {
        break;
      }
      anchorDir = parent;
      idx += 1;
    }
    const anchors = [
      `${anchorDir}.rs`,
      path.join(anchorDir, "mod.rs"),
      path.join(anchorDir, "lib.rs"),
      path.join(anchorDir, "main.rs"),
    ];
    return anchors.some((a) => canonicalRoot(a) === canonTarget);
  }
  return false;
}

/** Derive an inline-module-qualified symbol spec (e.g. `"a::run_split"` or
 *  `"a::Type::method"`) when a `pub use` path descends through inline `mod`
 *  blocks inside `targetFile`. Returns `undefined` when no inline module
 *  segments lie strictly between `targetFile`'s module segment and the leaf. */
export function inlineQualifiedSpecForFile(
  targetFile: string,
  pathSegments: readonly string[],
  targetSymbolSpec: string,
  barrelFile?: string,
): string | undefined {
  const trimmedSpec = targetSymbolSpec.trim();
  if (!trimmedSpec) {
    return undefined;
  }
  const firstSeg = pathSegments[0];
  const leadingKind: "crate" | "self" | "super" | undefined =
    firstSeg === "crate" || firstSeg === "self" || firstSeg === "super" ? firstSeg : undefined;
  let start = 0;
  while (
    start < pathSegments.length &&
    (pathSegments[start] === "crate" || pathSegments[start] === "self" || pathSegments[start] === "super")
  ) {
    start += 1;
  }
  const stripped = pathSegments.slice(start);
  if (stripped.length < 2) {
    return undefined;
  }
  const modSegments = stripped.slice(0, -1);
  const base = path.basename(targetFile);
  const canonTarget = canonicalRoot(targetFile);
  const { segments: fileModPath, hasSrcRoot } = deriveRustFileModulePath(canonTarget);

  let inlineMods: readonly string[] | undefined;
  let resolvedBySameCrate = false;
  if (base === "lib.rs" || base === "main.rs") {
    inlineMods = modSegments;
  } else if (
    barrelFile !== undefined &&
    (leadingKind === "self" || leadingKind === "super") &&
    isRelativeAnchorFile(targetFile, pathSegments, barrelFile)
  ) {
    inlineMods = modSegments;
  } else if (leadingKind === "crate" && hasSrcRoot) {
    if (
      modSegments.length >= fileModPath.length &&
      fileModPath.every((seg, i) => modSegments[i] === seg)
    ) {
      inlineMods = modSegments.slice(fileModPath.length);
    } else {
      return undefined;
    }
  } else {
    if (barrelFile !== undefined && leadingKind !== "crate" && hasSrcRoot) {
      const canonBarrel = canonicalRoot(barrelFile);
      const barrelMod = deriveRustFileModulePath(canonBarrel);
      const sameCrate =
        findNearestRustCrateRoot(canonBarrel) === findNearestRustCrateRoot(canonTarget) &&
        barrelMod.hasSrcRoot;
      if (sameCrate) {
        const candidateFullPaths: string[][] = [];
        if (leadingKind === "self") {
          candidateFullPaths.push([...barrelMod.segments, ...modSegments]);
        } else if (leadingKind === "super") {
          let superCount = 0;
          while (superCount < pathSegments.length && pathSegments[superCount] === "super") {
            superCount += 1;
          }
          if (superCount <= barrelMod.segments.length) {
            candidateFullPaths.push([
              ...barrelMod.segments.slice(0, barrelMod.segments.length - superCount),
              ...modSegments,
            ]);
          }
        } else {
          candidateFullPaths.push([...barrelMod.segments, ...modSegments]);
          if (barrelMod.segments.length > 0) {
            candidateFullPaths.push([...modSegments]);
          }
        }
        for (const fullModPath of candidateFullPaths) {
          if (
            fullModPath.length >= fileModPath.length &&
            fileModPath.every((seg, i) => fullModPath[i] === seg)
          ) {
            inlineMods = fullModPath.slice(fileModPath.length);
            resolvedBySameCrate = true;
            break;
          }
        }
      }
    }

    if (!resolvedBySameCrate) {
      let matchedLen = 0;
      const maxK = Math.min(fileModPath.length, modSegments.length);
      for (let k = maxK; k >= 1; k -= 1) {
        const offset = fileModPath.length - k;
        let allMatch = true;
        for (let i = 0; i < k; i += 1) {
          if (fileModPath[offset + i] !== modSegments[i]) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          matchedLen = k;
          break;
        }
      }
      if (matchedLen > 0) {
        inlineMods = modSegments.slice(matchedLen);
      } else if (
        barrelFile === undefined &&
        (leadingKind === "self" || leadingKind === "super") &&
        base === "mod.rs"
      ) {
        inlineMods = modSegments;
      } else {
        return undefined;
      }
    }
  }

  if (inlineMods === undefined || inlineMods.length === 0) {
    return undefined;
  }
  return [...inlineMods, trimmedSpec].join("::");
}

/** Shared bounded multi-hop resolver for one Rust `pub use` barrel step.
 *  Handles ambiguous barrel refusal, cycle prevention, LSP `definition()` +
 *  sibling-module fallback, cold-file `ensureOpen`, module re-exports, and
 *  associated-member tail propagation while preserving the entry barrel origin. */
export async function resolveRustPublicReexportHop<T>(params: {
  barrelFile: string;
  displayFile: string;
  rawText: string;
  symbolSpec: string;
  hopDepth: number;
  visited: Set<string>;
  entryOrigin?: RustReexportOrigin;
  extractor: RustReexportLookupExtractor;
  ensureOpenFile?: (filePath: string) => Promise<void>;
  /** When true, after resolving via `:line` to a symbol whose canonical name
   *  differs from `targetSymbolSpec`, re-query by that symbol name (used by
   *  `bodyCore` to recover chained aliased `#[cfg]` sibling arms). */
  requeryByResolvedSymbol?: boolean;
  resolveInFile: (
    targetFile: string,
    target: CallableSpec,
    nextHopDepth: number,
    visited: Set<string>,
    origin: RustReexportOrigin,
  ) => Promise<RustReexportTargetOutcome<T>>;
}): Promise<RustReexportHopOutcome<T>> {
  const {
    barrelFile,
    displayFile,
    rawText,
    symbolSpec,
    hopDepth,
    visited,
    entryOrigin,
    extractor,
    ensureOpenFile,
    requeryByResolvedSymbol,
    resolveInFile,
  } = params;

  if (hopDepth >= MAX_REEXPORT_HOPS) {
    return { status: "not-found" };
  }

  const parsedSpec = splitQualifiedCallableSpec(symbolSpec.trim());
  const reexportKey = parsedSpec.containers.length > 0 ? parsedSpec.containers[0] : parsedSpec.name;
  const reexports = parseRustPublicReexports(rawText).filter((e) => e.exportedName === reexportKey);

  if (reexports.length === 0) {
    return { status: "not-found" };
  }
  if (reexports.length > 1) {
    const lines = splitNormalizedLines(rawText);
    return {
      status: "ambiguous",
      candidates: reexports.map((r) => ({
        file: barrelFile,
        line: r.tokenLine0 + 1,
        character: r.tokenChar0 + 1,
        label: (lines[r.tokenLine0] ?? "").trim(),
        kind: "reexport" as const,
      })),
      message: `multiple public re-exports match '${symbolSpec}' in ${displayFile}`,
    };
  }

  const entry = reexports[0];
  const visitKey = `${barrelFile}\u0000${entry.exportedName}\u0000${symbolSpec}`;
  if (visited.has(visitKey)) {
    return { status: "not-found" };
  }
  visited.add(visitKey);

  const origin: RustReexportOrigin = entryOrigin ?? { file: barrelFile, line: entry.tokenLine0 + 1 };
  const targetSymbolSpec =
    parsedSpec.containers.length > 0
      ? [entry.origName, ...parsedSpec.containers.slice(1), parsedSpec.name].join("::")
      : entry.origName;
  const memberSpec =
    parsedSpec.containers.length > 0
      ? [...parsedSpec.containers.slice(1), parsedSpec.name].join("::")
      : undefined;

  const openTarget = async (targetFile: string): Promise<void> => {
    if (ensureOpenFile !== undefined) {
      try {
        await ensureOpenFile(targetFile);
      } catch {
        // best-effort open
      }
    }
    if (typeof extractor.ensureOpen === "function") {
      try {
        await extractor.ensureOpen(pathToFileURL(targetFile).href);
      } catch {
        // best-effort open
      }
    }
  };

  // Step A: LSP `definition()` at the re-exported identifier token.
  if (typeof extractor.definition === "function") {
    try {
      const def = await extractor.definition({
        uri: pathToFileURL(barrelFile).href,
        line: entry.tokenLine0,
        character: entry.tokenChar0,
      });
      if (def !== undefined && def.uri.startsWith("file:")) {
        let defFile: string | undefined;
        try {
          defFile = canonicalRoot(fileURLToPath(def.uri));
        } catch {
          defFile = undefined;
        }
        if (defFile !== undefined && !(defFile === barrelFile && def.range.startLine === entry.tokenLine0)) {
          await openTarget(defFile);
          const defLine1 = def.range.startLine + 1;
          const defIsFileModuleName =
            path.basename(defFile, ".rs") === entry.origName ||
            (path.basename(defFile) === "mod.rs" && path.basename(path.dirname(defFile)) === entry.origName);
          const defAtFileOrigin = def.range.startLine === 0 && def.range.startCharacter === 0;
          const defIsZeroRangeOrigin =
            defAtFileOrigin && def.range.endLine === 0 && def.range.endCharacter === 0;
          let defHasSameNameReexport = false;
          let defIsReexportOfEntryAtLine = false;
          if (defAtFileOrigin) {
            try {
              const defRaw = fs.readFileSync(defFile, "utf8");
              const defRawLines = splitNormalizedLines(defRaw);
              const defReexports = parseRustPublicReexports(defRaw);
              defHasSameNameReexport = defReexports.some((r) => r.exportedName === entry.origName);
              const lastLine0 = defRawLines.length - 1;
              const defIsFullFileModule =
                defIsFileModuleName &&
                lastLine0 >= 0 &&
                (def.range.endLine > lastLine0 ||
                  (def.range.endLine === lastLine0 &&
                    def.range.endCharacter >= (defRawLines[lastLine0]?.length ?? 0))) &&
                !resolveRustSiblingModuleFiles(barrelFile, entry.pathSegments, { treatLeafAsModule: false }).includes(
                  defFile,
                );
              if (!defIsFullFileModule) {
                defIsReexportOfEntryAtLine = defReexports.some(
                  (r) =>
                    r.exportedName === entry.origName &&
                    r.stmtStartLine0 <= def.range.startLine &&
                    def.range.startLine <= r.tokenLine0 &&
                    (def.range.endLine < r.stmtEndLine0 ||
                      (def.range.endLine === r.stmtEndLine0 && def.range.endCharacter <= r.stmtEndChar0)),
                );
              }
            } catch {
              defHasSameNameReexport = false;
              defIsReexportOfEntryAtLine = false;
            }
          }
          const defIsFileModuleOrigin = defAtFileOrigin && defIsFileModuleName && !defIsReexportOfEntryAtLine;
          const defIsCrateRootOrigin =
            defAtFileOrigin &&
            (path.basename(defFile) === "lib.rs" || path.basename(defFile) === "main.rs") &&
            (entry.origName === "crate" || entry.origName === "super" || entry.origName === "self") &&
            !defIsReexportOfEntryAtLine;
          const defIsReexportedModule =
            !defIsReexportOfEntryAtLine && (defIsFileModuleOrigin || defIsCrateRootOrigin || defIsZeroRangeOrigin);

          if (parsedSpec.containers.length > 0 && memberSpec !== undefined) {
            if (typeof extractor.documentSymbols === "function" && !defIsFileModuleOrigin && !defIsCrateRootOrigin) {
              let atDef: Awaited<ReturnType<typeof resolveAnySymbolTarget>> | undefined;
              try {
                atDef = await resolveAnySymbolTarget(
                  extractor as DocumentSymbolCapable,
                  defFile,
                  { kind: "line", line: defLine1 },
                  "lsp",
                  "rust",
                );
              } catch {
                atDef = undefined;
              }
              if (atDef !== undefined && atDef.status === "ok") {
                const isValidContainerAtDef =
                  atDef.target.kind !== "import" &&
                  atDef.target.kind !== "reexport" &&
                  !defIsZeroRangeOrigin &&
                  splitQualifiedCallableSpec(atDef.target.symbol).name === entry.origName;
                if (isValidContainerAtDef) {
                  const scopedSpec = `${atDef.target.symbol}::${memberSpec}`;
                  const byScoped = await resolveInFile(
                    defFile,
                    { kind: "symbol", symbolSpec: scopedSpec },
                    hopDepth + 1,
                    visited,
                    origin,
                  );
                  if (byScoped.status === "ok") {
                    return { status: "ok", value: byScoped.value, origin };
                  }
                  if (byScoped.status === "ambiguous") {
                    return byScoped;
                  }
                  return { status: "not-found" };
                }
              }
            }

            if (defIsReexportedModule) {
              const byMember = await resolveInFile(
                defFile,
                { kind: "symbol", symbolSpec: memberSpec },
                hopDepth + 1,
                visited,
                origin,
              );
              if (byMember.status === "ambiguous") {
                return byMember;
              }
              if (byMember.status === "ok") {
                return { status: "ok", value: byMember.value, origin };
              }
              if ((defIsFileModuleOrigin || defIsCrateRootOrigin) && defHasSameNameReexport) {
                return { status: "not-found" };
              }
            }

            const inlineSpec = inlineQualifiedSpecForFile(defFile, entry.pathSegments, targetSymbolSpec, barrelFile);
            if (inlineSpec !== undefined && inlineSpec !== targetSymbolSpec) {
              const byInline = await resolveInFile(
                defFile,
                { kind: "symbol", symbolSpec: inlineSpec },
                hopDepth + 1,
                visited,
                origin,
              );
              if (byInline.status === "ambiguous") {
                return byInline;
              }
              if (byInline.status === "ok") {
                return { status: "ok", value: byInline.value, origin };
              }
              return { status: "not-found" };
            }

            const bySym = await resolveInFile(
              defFile,
              { kind: "symbol", symbolSpec: targetSymbolSpec },
              hopDepth + 1,
              visited,
              origin,
            );
            if (bySym.status === "ambiguous") {
              return bySym;
            }
            if (bySym.status === "ok") {
              return { status: "ok", value: bySym.value, origin };
            }
          } else {
            let ambiguousFallback:
              | Extract<RustReexportHopOutcome<T>, { status: "ambiguous" }>
              | undefined;
            const inlineSpec = inlineQualifiedSpecForFile(defFile, entry.pathSegments, targetSymbolSpec, barrelFile);
            if (inlineSpec !== undefined && inlineSpec !== targetSymbolSpec) {
              const byInline = await resolveInFile(
                defFile,
                { kind: "symbol", symbolSpec: inlineSpec },
                hopDepth + 1,
                visited,
                origin,
              );
              if (byInline.status === "ambiguous") {
                ambiguousFallback = byInline;
              } else if (byInline.status === "ok") {
                const matchesDefLine =
                  byInline.coversDefLine !== undefined ? byInline.coversDefLine(defFile, defLine1) : true;
                if (matchesDefLine) {
                  return { status: "ok", value: byInline.value, origin };
                }
              }
            } else {
              const bySym = await resolveInFile(
                defFile,
                { kind: "symbol", symbolSpec: targetSymbolSpec },
                hopDepth + 1,
                visited,
                origin,
              );
              if (bySym.status === "ambiguous") {
                ambiguousFallback = bySym;
              } else if (bySym.status === "ok") {
                const matchesDefLine =
                  bySym.coversDefLine !== undefined ? bySym.coversDefLine(defFile, defLine1) : true;
                if (matchesDefLine) {
                  return { status: "ok", value: bySym.value, origin };
                }
              }
            }

            const byLine = await resolveInFile(
              defFile,
              { kind: "line", line: defLine1 },
              hopDepth + 1,
              visited,
              origin,
            );
            if (byLine.status === "ok" && byLine.isImport !== true) {
              if (
                requeryByResolvedSymbol === true &&
                byLine.symbol !== undefined &&
                byLine.symbol !== targetSymbolSpec
              ) {
                const byResolvedSym = await resolveInFile(
                  defFile,
                  { kind: "symbol", symbolSpec: byLine.symbol },
                  hopDepth + 1,
                  visited,
                  origin,
                );
                if (
                  byResolvedSym.status === "ok" &&
                  (byResolvedSym.coversDefLine !== undefined
                    ? byResolvedSym.coversDefLine(defFile, defLine1)
                    : true)
                ) {
                  return { status: "ok", value: byResolvedSym.value, origin };
                }
              }
              return { status: "ok", value: byLine.value, origin };
            }
            if (ambiguousFallback !== undefined) {
              return ambiguousFallback;
            }
          }
        }
      }
    } catch {
      // Fall through to same-crate sibling module lookup.
    }
  }

  // Step B: Same-crate sibling module fallback when `definition()` is absent,
  // empty, or pointed back to the barrel line.
  const siblingCandidates = resolveRustSiblingModuleFiles(barrelFile, entry.pathSegments);
  for (const candidateFile of siblingCandidates) {
    await openTarget(candidateFile);
    const inlineSpec = inlineQualifiedSpecForFile(candidateFile, entry.pathSegments, targetSymbolSpec, barrelFile);
    if (inlineSpec !== undefined && inlineSpec !== targetSymbolSpec) {
      const innerInline = await resolveInFile(
        candidateFile,
        { kind: "symbol", symbolSpec: inlineSpec },
        hopDepth + 1,
        visited,
        origin,
      );
      if (innerInline.status === "ambiguous") {
        return innerInline;
      }
      if (innerInline.status === "ok") {
        return { status: "ok", value: innerInline.value, origin };
      }
      continue;
    }
    const inner = await resolveInFile(
      candidateFile,
      { kind: "symbol", symbolSpec: targetSymbolSpec },
      hopDepth + 1,
      visited,
      origin,
    );
    if (inner.status === "ambiguous") {
      return inner;
    }
    if (inner.status === "ok") {
      return { status: "ok", value: inner.value, origin };
    }
  }

  if (memberSpec !== undefined) {
    const moduleCandidates = resolveRustSiblingModuleFiles(barrelFile, entry.pathSegments, {
      treatLeafAsModule: true,
    });
    for (const candidateFile of moduleCandidates) {
      await openTarget(candidateFile);
      const inner = await resolveInFile(
        candidateFile,
        { kind: "symbol", symbolSpec: memberSpec },
        hopDepth + 1,
        visited,
        origin,
      );
      if (inner.status === "ambiguous") {
        return inner;
      }
      if (inner.status === "ok") {
        return { status: "ok", value: inner.value, origin };
      }
    }
  }

  return { status: "not-found" };
}
