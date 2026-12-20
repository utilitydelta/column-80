/**
 * Offline Rust Cargo optional-feature discovery and bounded lexical
 * `#[cfg(feature = "...")]` / `#[cfg_attr(...)]` candidate scanner.
 *
 * `c80d` indexes Rust workspaces via `rust-analyzer` with default Cargo
 * features so mutually exclusive or fault-injection features never break
 * analysis. This module prevents silent omissions and false `provenZero: true`
 * claims by parsing workspace/member `Cargo.toml` `[features]` tables and
 * scanning workspace `.rs` files for target symbol references inside
 * inactive-feature spans.
 */
import * as fs from "fs";
import * as path from "path";
import {
  isInsideWorkspace,
  isRustCfgTestPredicate,
  isTestReferenceSite,
  skipRustAngleBracketsSafe,
  type LineSpan0,
} from "./callersCore";
import { isIgnoredScanDir } from "./ignoreDirs";
import { canonicalRoot } from "./paths";
import { splitNormalizedLines } from "./verbatimWindows";

export interface InactiveCfgCandidate {
  file: string;
  /** 1-based line number of the candidate site. */
  line: number;
  /** Normalized `cfg(...)` predicate expression, e.g. `feature = "plant-f4i-copied-unreplicated"`. */
  featureExpr: string;
  /** Trimmed verbatim on-disk line at `line`. */
  snippet: string;
  /** True when the candidate site belongs to a test file, `#[cfg(test)]`, or `#[test]`. */
  isTest: boolean;
  /** Verbatim disk lines when `--usages` on `callers` or on `c80 refs`. */
  window?: { startLine: number; endLine: number; text: string };
}

export interface CargoCrateFeatures {
  crateDir: string;
  manifestPath: string;
  declared: string[];
  active: string[];
  inactive: string[];
}

export interface CargoOptionalFeatures {
  workspaceRoot: string;
  /** Sorted union of optional features not enabled by default across all workspace crates. */
  inactiveFeatures: string[];
  crates: CargoCrateFeatures[];
}

export interface RustInactiveCfgSpan {
  startOffset: number;
  endOffset: number;
  startLine0: number;
  endLine0: number;
  featureExpr: string;
  features: string[];
  /** True when the guard evaluates strictly to `false` under default Cargo
   *  features (e.g. `feature = "x"`, `all(..., feature = "x")`, `not(feature = "active")`),
   *  as opposed to `maybe-inactive` (`any(unix, feature = "x")`). */
  definiteInactive?: boolean;
  /** True when the span covers only the inner argument list of a `#[cfg_attr(...)]`. */
  attrTokensOnly?: boolean;
  /** True when an enclosing guard (e.g. `#[cfg(test)]` or `#[cfg(all(test, ...))]`) marks the span as test-only. */
  isTest?: boolean;
  /** Set when an inactive span guards an external module declaration `mod <name>;`. */
  externalModName?: string;
  /** Value of an accompanying `#[path = "..."]` attribute on `mod <name>;`, if any. */
  externalModPathAttr?: string;
}

export interface ScanInactiveRustOptions {
  workspaceRoot: string;
  projectRoot?: string;
  targetFile: string;
  /** 0-based declaration line of the target symbol. */
  targetDefLine0: number;
  /** Target symbol name (may be qualified like `Sequencer::admit_writes`). */
  targetSymbol: string;
  mode: "callers" | "refs";
  /** Active LSP sites keyed as `${canonicalFile}\u0000${line1}` to avoid double-reporting. */
  activeSites: ReadonlySet<string>;
  noTests: boolean;
  includeWindows: boolean;
  contextLines: number;
  /** Optional UTF-8 byte ceiling across emitted candidate windows (`0` or undefined = unlimited). */
  maxWindowBytes?: number;
  lineCache?: Map<string, readonly string[] | undefined>;
  cargoFeatures?: CargoOptionalFeatures;
}

export interface ScanInactiveRustResult {
  workspaceInactiveFeatures: string[];
  /** Set when the target symbol's own declaration sits inside an inactive `#[cfg(feature)]` span. */
  targetInactiveGuard?: { featureExpr: string; features: string[] };
  candidates: InactiveCfgCandidate[];
  /** Count of inactive candidates omitted to respect `maxWindowBytes`. */
  truncatedCount: number;
  /** Sorted feature names implicated by candidates omitted due to `maxWindowBytes`. */
  truncatedFeatures: string[];
  filteredTestCount: number;
  filteredTestFeatures: string[];
  skippedFiles: number;
}

const MAX_RS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_RS_FILES = 5_000;
const MAX_MANIFEST_WALK_DEPTH = 5;

const CARGO_EXTRA_SKIP_DIRS = new Set([
  "spikes",
  "scratch",
  "sessions",
]);

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Minimal offline TOML section parser for Cargo `[workspace]` and `[features]`
// ---------------------------------------------------------------------------

/** Strip TOML `#` comments outside quoted/multiline strings while preserving newlines. */
function stripTomlComments(raw: string): string {
  const src = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
      const end = src.indexOf('"""', i + 3);
      if (end < 0) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, end + 3);
      i = end + 3;
      continue;
    }
    if (ch === "'" && src[i + 1] === "'" && src[i + 2] === "'") {
      const end = src.indexOf("'''", i + 3);
      if (end < 0) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, end + 3);
      i = end + 3;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === '"' || src[j] === "\n") {
          j += 1;
          break;
        }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== "'" && src[j] !== "\n") {
        j += 1;
      }
      if (j < src.length) {
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "#") {
      const nl = src.indexOf("\n", i + 1);
      if (nl < 0) {
        break;
      }
      out += "\n";
      i = nl + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unescapeTomlBasicString(inner: string): string {
  return inner.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})/g, (m, esc: string) => {
    switch (esc) {
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "/":
        return "/";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        if (esc.startsWith("u") || esc.startsWith("U")) {
          const cp = Number.parseInt(esc.slice(1), 16);
          return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
        }
        return esc;
    }
  });
}

function parseTomlStringToken(text: string, start: number): { value: string; next: number } | undefined {
  const ch = text[start];
  if (ch === '"') {
    let i = start + 1;
    while (i < text.length) {
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        return { value: unescapeTomlBasicString(text.slice(start + 1, i)), next: i + 1 };
      }
      i += 1;
    }
    return undefined;
  }
  if (ch === "'") {
    const close = text.indexOf("'", start + 1);
    if (close < 0) {
      return undefined;
    }
    return { value: text.slice(start + 1, close), next: close + 1 };
  }
  return undefined;
}

function parseTomlStringArray(text: string, openBracketIdx: number): { items: string[]; next: number } | undefined {
  if (text[openBracketIdx] !== "[") {
    return undefined;
  }
  const items: string[] = [];
  let i = openBracketIdx + 1;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i])) {
      i += 1;
    }
    if (i >= text.length) {
      return undefined;
    }
    if (text[i] === "]") {
      return { items, next: i + 1 };
    }
    const str = parseTomlStringToken(text, i);
    if (str !== undefined) {
      items.push(str.value);
      i = str.next;
      continue;
    }
    // Skip unexpected non-string element until next `,` or `]`.
    while (i < text.length && text[i] !== "," && text[i] !== "]") {
      i += 1;
    }
  }
  return undefined;
}

function skipTomlMultilineString(text: string, start: number): number {
  const ch = text[start];
  if (ch === '"' && text[start + 1] === '"' && text[start + 2] === '"') {
    const close = text.indexOf('"""', start + 3);
    return close < 0 ? text.length : close + 3;
  }
  if (ch === "'" && text[start + 1] === "'" && text[start + 2] === "'") {
    const close = text.indexOf("'''", start + 3);
    return close < 0 ? text.length : close + 3;
  }
  return -1;
}

function parseTomlSectionBody(text: string, start: number): { body: string; next: number } {
  let i = start;
  let bracketDepth = 0;
  let braceDepth = 0;
  let atLineStart = true;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") {
      atLineStart = true;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (atLineStart && bracketDepth === 0 && braceDepth === 0 && ch === "[") {
      return { body: text.slice(start, i), next: i };
    }
    atLineStart = false;
    if (ch === '"' || ch === "'") {
      const multiEnd = skipTomlMultilineString(text, i);
      if (multiEnd > i) {
        i = multiEnd;
        continue;
      }
      const str = parseTomlStringToken(text, i);
      if (str !== undefined) {
        i = str.next;
        continue;
      }
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}" && braceDepth > 0) braceDepth -= 1;
    i += 1;
  }
  return { body: text.slice(start), next: text.length };
}

function extractTomlSections(raw: string): Array<{ header: string; body: string }> {
  const clean = stripTomlComments(raw);
  const sections: Array<{ header: string; body: string }> = [];
  let i = 0;
  let atLineStart = true;
  while (i < clean.length) {
    const ch = clean[i];
    if (ch === "\n") {
      atLineStart = true;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (atLineStart && ch === "[") {
      const nl = clean.indexOf("\n", i);
      const lineEnd = nl < 0 ? clean.length : nl;
      const line = clean.slice(i, lineEnd).trim();
      if (line.startsWith("[[") && line.endsWith("]]")) {
        const header = line.slice(2, -2).trim();
        const bodyStart = nl < 0 ? clean.length : nl + 1;
        const { body, next } = parseTomlSectionBody(clean, bodyStart);
        sections.push({ header: `[${header}]`, body });
        i = next;
        atLineStart = true;
        continue;
      }
      if (line.startsWith("[") && line.endsWith("]")) {
        const header = line.slice(1, -1).trim();
        const bodyStart = nl < 0 ? clean.length : nl + 1;
        const { body, next } = parseTomlSectionBody(clean, bodyStart);
        sections.push({ header, body });
        i = next;
        atLineStart = true;
        continue;
      }
    }
    atLineStart = false;
    if (ch === '"' || ch === "'") {
      const multiEnd = skipTomlMultilineString(clean, i);
      if (multiEnd > i) {
        i = multiEnd;
        continue;
      }
      const str = parseTomlStringToken(clean, i);
      if (str !== undefined) {
        i = str.next;
        continue;
      }
    }
    i += 1;
  }
  return sections;
}

function parseKeyArrayAssignments(body: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (i >= body.length) {
      break;
    }
    let key: string | undefined;
    if (body[i] === '"' || body[i] === "'") {
      const str = parseTomlStringToken(body, i);
      if (str !== undefined) {
        key = str.value;
        i = str.next;
      }
    } else if (/[A-Za-z0-9_-]/.test(body[i])) {
      let j = i;
      while (j < body.length && /[A-Za-z0-9_.-]/.test(body[j])) {
        j += 1;
      }
      key = body.slice(i, j);
      i = j;
    }
    if (key === undefined) {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    while (i < body.length && (body[i] === " " || body[i] === "\t")) {
      i += 1;
    }
    if (body[i] !== "=") {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i += 1;
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (body[i] === "[") {
      const arr = parseTomlStringArray(body, i);
      if (arr !== undefined) {
        map.set(key, arr.items);
        i = arr.next;
        continue;
      }
    }
    const nl = body.indexOf("\n", i);
    i = nl < 0 ? body.length : nl + 1;
  }
  return map;
}

function readTomlKey(text: string, start: number): { segments: string[]; next: number } | undefined {
  const segments: string[] = [];
  let i = start;
  while (i < text.length) {
    while (i < text.length && (text[i] === " " || text[i] === "\t")) {
      i += 1;
    }
    if (i >= text.length) {
      return undefined;
    }
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const str = parseTomlStringToken(text, i);
      if (str === undefined) {
        return undefined;
      }
      segments.push(str.value);
      i = str.next;
    } else if (/[A-Za-z0-9_-]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_-]/.test(text[j])) {
        j += 1;
      }
      segments.push(text.slice(i, j));
      i = j;
    } else {
      return undefined;
    }
    while (i < text.length && (text[i] === " " || text[i] === "\t")) {
      i += 1;
    }
    if (text[i] === ".") {
      i += 1;
      continue;
    }
    return { segments, next: i };
  }
  return undefined;
}

function parseTomlHeaderSegments(header: string): string[] | undefined {
  const res = readTomlKey(header, 0);
  if (res === undefined) {
    return undefined;
  }
  let i = res.next;
  while (i < header.length && (header[i] === " " || header[i] === "\t")) {
    i += 1;
  }
  return i === header.length ? res.segments : undefined;
}

function skipTomlValue(text: string, start: number): number {
  let i = start;
  if (i >= text.length) {
    return i;
  }
  const ch = text[i];
  if (ch === '"' || ch === "'") {
    const multiEnd = skipTomlMultilineString(text, i);
    if (multiEnd > i) {
      return multiEnd;
    }
    const str = parseTomlStringToken(text, i);
    if (str !== undefined) {
      return str.next;
    }
    const nl = text.indexOf("\n", i);
    return nl < 0 ? text.length : nl;
  }
  if (ch === "[" || ch === "{") {
    let bracketDepth = 0;
    let braceDepth = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === '"' || c === "'") {
        const multiEnd = skipTomlMultilineString(text, i);
        if (multiEnd > i) {
          i = multiEnd;
          continue;
        }
        const str = parseTomlStringToken(text, i);
        if (str !== undefined) {
          i = str.next;
          continue;
        }
      }
      if (c === "[") {
        bracketDepth += 1;
      } else if (c === "]" && bracketDepth > 0) {
        bracketDepth -= 1;
        if (bracketDepth === 0 && braceDepth === 0) {
          return i + 1;
        }
      } else if (c === "{") {
        braceDepth += 1;
      } else if (c === "}" && braceDepth > 0) {
        braceDepth -= 1;
        if (bracketDepth === 0 && braceDepth === 0) {
          return i + 1;
        }
      }
      i += 1;
    }
    return text.length;
  }
  while (i < text.length && text[i] !== "," && text[i] !== "}" && text[i] !== "\n") {
    i += 1;
  }
  return i;
}

function parseTomlInlineTableHasOptionalTrue(
  text: string,
  openBraceIdx: number,
): { optionalTrue: boolean; next: number } {
  if (text[openBraceIdx] !== "{") {
    return { optionalTrue: false, next: openBraceIdx };
  }
  let optionalTrue = false;
  let i = openBraceIdx + 1;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i])) {
      i += 1;
    }
    if (i >= text.length) {
      return { optionalTrue, next: text.length };
    }
    if (text[i] === "}") {
      return { optionalTrue, next: i + 1 };
    }
    const key = readTomlKey(text, i);
    if (key === undefined) {
      const end = skipTomlValue(text, i);
      i = end > i ? end : text[i] === "}" ? i : i + 1;
      continue;
    }
    i = key.next;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) {
      i += 1;
    }
    if (text[i] !== "=") {
      const end = skipTomlValue(text, i);
      i = end > i ? end : text[i] === "}" ? i : i + 1;
      continue;
    }
    i += 1;
    while (i < text.length && /\s/.test(text[i])) {
      i += 1;
    }
    const valStart = i;
    const valEnd = skipTomlValue(text, valStart);
    if (key.segments.length === 1 && key.segments[0] === "optional") {
      if (text.slice(valStart, valEnd).trim() === "true") {
        optionalTrue = true;
      }
    }
    i = valEnd > valStart ? valEnd : valStart + 1;
  }
  return { optionalTrue, next: text.length };
}

function collectOptionalDepsFromTableBody(body: string, optionalDeps: Set<string>): void {
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (i >= body.length) {
      break;
    }
    const key = readTomlKey(body, i);
    if (key === undefined) {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i = key.next;
    while (i < body.length && (body[i] === " " || body[i] === "\t")) {
      i += 1;
    }
    if (body[i] !== "=") {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i += 1;
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (key.segments.length === 1 && body[i] === "{") {
      const tbl = parseTomlInlineTableHasOptionalTrue(body, i);
      if (tbl.optionalTrue) {
        optionalDeps.add(key.segments[0]);
      }
      i = tbl.next;
      continue;
    }
    const valEnd = skipTomlValue(body, i);
    if (
      key.segments.length === 2 &&
      key.segments[1] === "optional" &&
      body.slice(i, valEnd).trim() === "true"
    ) {
      optionalDeps.add(key.segments[0]);
    }
    i = valEnd > i ? valEnd : i + 1;
  }
}

function hasOptionalTrueInSubtableBody(body: string): boolean {
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (i >= body.length) {
      break;
    }
    const key = readTomlKey(body, i);
    if (key === undefined) {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i = key.next;
    while (i < body.length && (body[i] === " " || body[i] === "\t")) {
      i += 1;
    }
    if (body[i] !== "=") {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i += 1;
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    const valEnd = skipTomlValue(body, i);
    if (key.segments.length === 1 && key.segments[0] === "optional" && body.slice(i, valEnd).trim() === "true") {
      return true;
    }
    i = valEnd > i ? valEnd : i + 1;
  }
  return false;
}

function isCargoDepTableSegment(seg: string): boolean {
  return seg === "dependencies" || seg === "build-dependencies";
}

/** Parse a `Cargo.toml` `[features]` table and implicit `optional = true`
 *  dependency features, computing active (transitive closure of `default`)
 *  vs inactive feature names. */
export function parseCargoTomlFeatures(rawToml: string): {
  declared: string[];
  active: string[];
  inactive: string[];
} {
  const sections = extractTomlSections(rawToml);
  const featureDefs = new Map<string, string[]>();
  const optionalDeps = new Set<string>();
  for (const sec of sections) {
    if (sec.header === "features") {
      for (const [k, v] of parseKeyArrayAssignments(sec.body)) {
        featureDefs.set(k, v);
      }
      continue;
    }
    const segs = parseTomlHeaderSegments(sec.header);
    if (segs === undefined) {
      continue;
    }
    if (
      (segs.length === 1 && isCargoDepTableSegment(segs[0])) ||
      (segs.length === 3 && segs[0] === "target" && isCargoDepTableSegment(segs[2]))
    ) {
      collectOptionalDepsFromTableBody(sec.body, optionalDeps);
    } else if (segs.length === 2 && isCargoDepTableSegment(segs[0])) {
      if (hasOptionalTrueInSubtableBody(sec.body)) {
        optionalDeps.add(segs[1]);
      }
    } else if (segs.length === 4 && segs[0] === "target" && isCargoDepTableSegment(segs[2])) {
      if (hasOptionalTrueInSubtableBody(sec.body)) {
        optionalDeps.add(segs[3]);
      }
    }
  }

  // In Cargo, referencing `"dep:<name>"` anywhere in `[features]` suppresses
  // the implicit feature normally synthesized for optional dependency `<name>`.
  const depSuppressed = new Set<string>();
  for (const deps of featureDefs.values()) {
    for (const rawItem of deps) {
      const item = rawItem.trim();
      if (item.startsWith("dep:")) {
        const depName = item.slice(4).trim();
        if (depName.length > 0) {
          depSuppressed.add(depName);
        }
      }
    }
  }
  for (const depName of optionalDeps) {
    if (!featureDefs.has(depName) && !depSuppressed.has(depName)) {
      featureDefs.set(depName, []);
    }
  }

  if (featureDefs.size === 0) {
    return { declared: [], active: [], inactive: [] };
  }

  const activeSet = new Set<string>();
  const queue: string[] = [];
  if (featureDefs.has("default")) {
    activeSet.add("default");
    queue.push("default");
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const deps = featureDefs.get(cur) ?? [];
    for (const rawItem of deps) {
      const item = rawItem.trim();
      if (item.length === 0 || item.startsWith("dep:")) {
        continue;
      }
      const slashIdx = item.indexOf("/");
      if (slashIdx >= 0) {
        // `dep_crate/feat` enables implicit feature `dep_crate` if declared locally;
        // `dep_crate?/feat` is weak and does not activate `dep_crate`.
        const left = item.slice(0, slashIdx);
        if (!left.endsWith("?") && featureDefs.has(left) && !activeSet.has(left)) {
          activeSet.add(left);
          queue.push(left);
        }
        continue;
      }
      if (!activeSet.has(item)) {
        activeSet.add(item);
        if (featureDefs.has(item)) {
          queue.push(item);
        }
      }
    }
  }

  const declared = [...featureDefs.keys()].filter((k) => k !== "default").sort(compareCodeUnit);
  // Retain all default-enabled features (including implicit optional dependencies
  // listed in `default = ["serde"]` without an explicit key in `[features]`).
  const active = [...activeSet].filter((k) => k !== "default").sort(compareCodeUnit);
  const inactive = declared.filter((k) => !activeSet.has(k));
  return { declared, active, inactive };
}

/** Parse `[workspace] members` and `exclude` patterns from a `Cargo.toml`. */
export function parseCargoWorkspaceConfig(rawToml: string): {
  isWorkspace: boolean;
  members: string[];
  exclude: string[];
} {
  const sections = extractTomlSections(rawToml);
  let isWorkspace = false;
  const members: string[] = [];
  const exclude: string[] = [];
  for (const sec of sections) {
    if (sec.header === "workspace") {
      isWorkspace = true;
      const kv = parseKeyArrayAssignments(sec.body);
      for (const m of kv.get("members") ?? []) {
        members.push(m);
      }
      for (const e of kv.get("exclude") ?? []) {
        exclude.push(e);
      }
    }
  }
  return { isWorkspace, members, exclude };
}

function globSegmentMatches(pattern: string, name: string): boolean {
  if (pattern === "*") {
    return true;
  }
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`).test(name);
}

const MAX_WORKSPACE_GLOB_DEPTH = 16;
const MAX_WORKSPACE_GLOB_DIRS = 2_000;

function isDirSafe(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isDirectory();
  } catch {
    return false;
  }
}

/** VCS and build-artifact directories excluded during `[workspace] members` /
 *  `exclude` glob expansion so valid member crates named `build`, `dist`,
 *  `vendor`, or `obj` remain reachable. */
const WORKSPACE_GLOB_SKIP_DIRS = new Set([".git", "target", ".cargo", "node_modules"]);

function isSkippedWorkspaceGlobDir(name: string): boolean {
  if (name.startsWith(".")) {
    return true;
  }
  const lower = name.toLowerCase();
  return WORKSPACE_GLOB_SKIP_DIRS.has(lower) || lower.startsWith("target-");
}

function expandWorkspaceMemberPattern(baseDir: string, rawPattern: string): string[] {
  const normalized = rawPattern.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (normalized.length === 0 || normalized === ".") {
    return [baseDir];
  }
  const rawSegs = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (rawSegs.length === 0) {
    return [baseDir];
  }
  const segs: string[] = [];
  for (const s of rawSegs) {
    if (s === "**" && segs[segs.length - 1] === "**") {
      continue;
    }
    segs.push(s);
  }

  let frontier = [baseDir];
  for (const seg of segs) {
    const nextFrontier: string[] = [];
    const seenCanon = new Set<string>();
    const addDir = (dirPath: string): boolean => {
      const canon = canonicalRoot(dirPath);
      if (seenCanon.has(canon)) {
        return false;
      }
      seenCanon.add(canon);
      nextFrontier.push(dirPath);
      return true;
    };

    if (seg === "**") {
      const queue: Array<{ dir: string; depth: number }> = [];
      for (const dir of frontier) {
        if (isDirSafe(dir) && addDir(dir)) {
          queue.push({ dir, depth: 0 });
        }
      }
      while (queue.length > 0 && nextFrontier.length < MAX_WORKSPACE_GLOB_DIRS) {
        const current = queue.shift()!;
        if (current.depth >= MAX_WORKSPACE_GLOB_DEPTH) {
          continue;
        }
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(current.dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of entries) {
          if (nextFrontier.length >= MAX_WORKSPACE_GLOB_DIRS) {
            break;
          }
          if (isSkippedWorkspaceGlobDir(ent.name)) {
            continue;
          }
          const child = path.join(current.dir, ent.name);
          if (!(ent.isDirectory() || (ent.isSymbolicLink() && isDirSafe(child)))) {
            continue;
          }
          if (addDir(child)) {
            queue.push({ dir: child, depth: current.depth + 1 });
          }
        }
      }
      frontier = nextFrontier;
      if (frontier.length === 0) {
        break;
      }
      continue;
    }

    const hasWildcard = seg.includes("*") || seg.includes("?");
    for (const dir of frontier) {
      if (!hasWildcard) {
        const child = path.resolve(dir, seg);
        if (isDirSafe(child)) {
          addDir(child);
        }
        continue;
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (isSkippedWorkspaceGlobDir(ent.name)) {
          continue;
        }
        const child = path.join(dir, ent.name);
        if (!(ent.isDirectory() || (ent.isSymbolicLink() && isDirSafe(child)))) {
          continue;
        }
        if (globSegmentMatches(seg, ent.name)) {
          addDir(child);
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.length === 0) {
      break;
    }
  }
  return frontier;
}

const MAX_CARGO_PATH_DEP_CRATES = 256;

function isSameOrInsideDir(candidatePath: string, dirPath: string): boolean {
  const rel = path.relative(dirPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isCargoAnyDepTableSegment(seg: string): boolean {
  return seg === "dependencies" || seg === "dev-dependencies" || seg === "build-dependencies";
}

function parseTomlInlineTablePathValue(
  text: string,
  openBraceIdx: number,
): { pathValue?: string; next: number } {
  let i = openBraceIdx + 1;
  let pathValue: string | undefined;
  while (i < text.length) {
    while (i < text.length && (/\s/.test(text[i]) || text[i] === ",")) {
      i += 1;
    }
    if (i >= text.length) {
      break;
    }
    if (text[i] === "}") {
      return { ...(pathValue !== undefined ? { pathValue } : {}), next: i + 1 };
    }
    const key = readTomlKey(text, i);
    if (key === undefined) {
      i += 1;
      continue;
    }
    i = key.next;
    while (i < text.length && /\s/.test(text[i])) {
      i += 1;
    }
    if (text[i] !== "=") {
      continue;
    }
    i += 1;
    while (i < text.length && /\s/.test(text[i])) {
      i += 1;
    }
    if (key.segments.length === 1 && key.segments[0] === "path") {
      const str = parseTomlStringToken(text, i);
      if (str !== undefined) {
        pathValue = str.value;
        i = str.next;
        continue;
      }
    }
    const valEnd = skipTomlValue(text, i);
    i = valEnd > i ? valEnd : i + 1;
  }
  return { ...(pathValue !== undefined ? { pathValue } : {}), next: text.length };
}

function collectPathDepsFromTableBody(body: string, out: string[]): void {
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (i >= body.length) {
      break;
    }
    const key = readTomlKey(body, i);
    if (key === undefined) {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i = key.next;
    while (i < body.length && (body[i] === " " || body[i] === "\t")) {
      i += 1;
    }
    if (body[i] !== "=") {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i += 1;
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (key.segments.length === 1 && body[i] === "{") {
      const tbl = parseTomlInlineTablePathValue(body, i);
      if (tbl.pathValue !== undefined && tbl.pathValue.length > 0) {
        out.push(tbl.pathValue);
      }
      i = tbl.next;
      continue;
    }
    if (key.segments.length === 2 && key.segments[1] === "path") {
      const str = parseTomlStringToken(body, i);
      if (str !== undefined) {
        if (str.value.length > 0) {
          out.push(str.value);
        }
        i = str.next;
        continue;
      }
    }
    const valEnd = skipTomlValue(body, i);
    i = valEnd > i ? valEnd : i + 1;
  }
}

function collectPathFromSubtableBody(body: string, out: string[]): void {
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (i >= body.length) {
      break;
    }
    const key = readTomlKey(body, i);
    if (key === undefined) {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i = key.next;
    while (i < body.length && (body[i] === " " || body[i] === "\t")) {
      i += 1;
    }
    if (body[i] !== "=") {
      const nl = body.indexOf("\n", i);
      i = nl < 0 ? body.length : nl + 1;
      continue;
    }
    i += 1;
    while (i < body.length && /\s/.test(body[i])) {
      i += 1;
    }
    if (key.segments.length === 1 && key.segments[0] === "path") {
      const str = parseTomlStringToken(body, i);
      if (str !== undefined) {
        if (str.value.length > 0) {
          out.push(str.value);
        }
        i = str.next;
        continue;
      }
    }
    const valEnd = skipTomlValue(body, i);
    i = valEnd > i ? valEnd : i + 1;
  }
}

function extractCargoPathDepDirs(rawToml: string, manifestDir: string): string[] {
  const sections = extractTomlSections(rawToml);
  const rawPaths: string[] = [];
  for (const sec of sections) {
    const segs = parseTomlHeaderSegments(sec.header);
    if (segs === undefined || segs.length === 0) {
      continue;
    }
    const last = segs[segs.length - 1];
    const isDirectDepTable =
      (segs.length === 1 && isCargoAnyDepTableSegment(last)) ||
      (segs.length === 2 && segs[0] === "workspace" && last === "dependencies") ||
      (segs.length === 3 && segs[0] === "target" && isCargoAnyDepTableSegment(last)) ||
      (segs.length === 2 && segs[0] === "patch");
    if (isDirectDepTable) {
      collectPathDepsFromTableBody(sec.body, rawPaths);
      continue;
    }
    const prev = segs.length >= 2 ? segs[segs.length - 2] : "";
    const isDepSubtable =
      (segs.length === 2 && isCargoAnyDepTableSegment(prev)) ||
      (segs.length === 3 && segs[0] === "workspace" && prev === "dependencies") ||
      (segs.length === 4 && segs[0] === "target" && isCargoAnyDepTableSegment(prev)) ||
      (segs.length === 3 && segs[0] === "patch");
    if (isDepSubtable) {
      collectPathFromSubtableBody(sec.body, rawPaths);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rel of rawPaths) {
    const resolved = path.resolve(manifestDir, rel);
    try {
      if (fs.statSync(path.join(resolved, "Cargo.toml")).isFile()) {
        const canon = canonicalRoot(resolved);
        if (!seen.has(canon)) {
          seen.add(canon);
          out.push(canon);
        }
      }
    } catch {
      // missing or unreadable path dep
    }
  }
  return out;
}

function findNearestCargoManifestDir(filePath: string): string | undefined {
  let dir = path.dirname(filePath);
  for (;;) {
    try {
      if (fs.statSync(path.join(dir, "Cargo.toml")).isFile()) {
        return canonicalRoot(dir);
      }
    } catch {
      // absent
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

export interface RustCargoMembershipResult {
  attached: boolean;
  reason?: string;
}

/** Pure-Node check verifying whether `filePath` belongs to a Cargo package
 *  loaded by `projectRoot/Cargo.toml` (handling virtual `[workspace]`,
 *  hybrid `[workspace]` + `[package]`, single `[package]`, `[workspace] exclude`,
 *  and bounded local `path =` dependencies). */
export function checkRustFileCargoMembership(filePath: string, projectRoot: string): RustCargoMembershipResult {
  const canonFile = canonicalRoot(filePath);
  const canonRoot = canonicalRoot(projectRoot);
  const rootManifestPath = path.join(canonRoot, "Cargo.toml");
  let rootToml: string;
  try {
    if (!fs.statSync(rootManifestPath).isFile()) {
      return { attached: false, reason: "no Cargo.toml at loaded project root" };
    }
    rootToml = fs.readFileSync(rootManifestPath, "utf8");
  } catch {
    return { attached: false, reason: "no Cargo.toml at loaded project root" };
  }

  const sections = extractTomlSections(rootToml);
  const hasRootPackage = sections.some((s) => s.header === "package");
  const wsCfg = parseCargoWorkspaceConfig(rootToml);

  const expandPathDeps = (
    seeds: ReadonlyArray<{ dir: string; raw: string }>,
    loadedPackageDirs: Set<string>,
  ): void => {
    const queue: Array<{ dir: string; raw: string }> = [...seeds];
    const scannedDirs = new Set<string>(seeds.map((s) => s.dir));
    while (queue.length > 0 && loadedPackageDirs.size < MAX_CARGO_PATH_DEP_CRATES) {
      const current = queue.shift()!;
      for (const depDir of extractCargoPathDepDirs(current.raw, current.dir)) {
        if (loadedPackageDirs.size >= MAX_CARGO_PATH_DEP_CRATES) {
          break;
        }
        loadedPackageDirs.add(depDir);
        if (!scannedDirs.has(depDir)) {
          scannedDirs.add(depDir);
          try {
            const depRaw = fs.readFileSync(path.join(depDir, "Cargo.toml"), "utf8");
            queue.push({ dir: depDir, raw: depRaw });
          } catch {
            // unreadable dep manifest
          }
        }
      }
    }
  };

  if (wsCfg.isWorkspace) {
    const excludedDirs = new Set<string>();
    for (const exPat of wsCfg.exclude) {
      for (const dir of expandWorkspaceMemberPattern(canonRoot, exPat)) {
        excludedDirs.add(canonicalRoot(dir));
      }
    }
    for (const exDir of excludedDirs) {
      if (isSameOrInsideDir(canonFile, exDir)) {
        return { attached: false, reason: "file lies under a [workspace] exclude directory" };
      }
    }

    const loadedPackageDirs = new Set<string>();
    const seedManifests: Array<{ dir: string; raw: string }> = [{ dir: canonRoot, raw: rootToml }];
    if (hasRootPackage) {
      loadedPackageDirs.add(canonRoot);
    }
    for (const memPat of wsCfg.members) {
      for (const dir of expandWorkspaceMemberPattern(canonRoot, memPat)) {
        const canonDir = canonicalRoot(dir);
        let excluded = false;
        for (const exDir of excludedDirs) {
          if (isSameOrInsideDir(canonDir, exDir)) {
            excluded = true;
            break;
          }
        }
        if (excluded || (canonDir === canonRoot && !hasRootPackage)) {
          continue;
        }
        try {
          const manifestPath = path.join(canonDir, "Cargo.toml");
          if (fs.statSync(manifestPath).isFile()) {
            loadedPackageDirs.add(canonDir);
            if (canonDir !== canonRoot) {
              seedManifests.push({ dir: canonDir, raw: fs.readFileSync(manifestPath, "utf8") });
            }
          }
        } catch {
          // missing member Cargo.toml
        }
      }
    }
    expandPathDeps(seedManifests, loadedPackageDirs);

    const nearestManifestDir = findNearestCargoManifestDir(canonFile);
    if (nearestManifestDir !== undefined && loadedPackageDirs.has(nearestManifestDir)) {
      return { attached: true };
    }
    return { attached: false, reason: "file does not belong to any loaded Cargo workspace member" };
  }

  if (!hasRootPackage) {
    return { attached: false, reason: "Cargo.toml at loaded project root declares neither [package] nor [workspace]" };
  }

  const loadedPackageDirs = new Set<string>([canonRoot]);
  expandPathDeps([{ dir: canonRoot, raw: rootToml }], loadedPackageDirs);
  const nearestManifestDir = findNearestCargoManifestDir(canonFile);
  if (nearestManifestDir !== undefined && loadedPackageDirs.has(nearestManifestDir)) {
    return { attached: true };
  }
  if (isSameOrInsideDir(canonFile, canonRoot)) {
    return {
      attached: false,
      reason: "file belongs to a nested unreferenced Cargo.toml outside the loaded Cargo package",
    };
  }
  return { attached: false, reason: "file is outside the loaded Cargo package" };
}

/** Discover optional non-default Cargo features across a Rust workspace and its
 *  member/nested crates (skipping `target/` and `.git/`). Pure Node, offline. */
export function discoverCargoOptionalFeatures(workspaceRoot: string, projectRoot?: string): CargoOptionalFeatures {
  const canonWs = canonicalRoot(workspaceRoot);
  const rootsToSeed = [canonWs];
  if (projectRoot !== undefined) {
    const canonProj = canonicalRoot(projectRoot);
    if (!rootsToSeed.includes(canonProj)) {
      rootsToSeed.push(canonProj);
    }
  }

  const excludedDirs = new Set<string>();
  const manifestPaths = new Set<string>();

  const addManifestIfExists = (dir: string): string | undefined => {
    const canonDir = canonicalRoot(dir);
    if (excludedDirs.has(canonDir)) {
      return undefined;
    }
    const manifest = path.join(canonDir, "Cargo.toml");
    try {
      if (fs.statSync(manifest).isFile()) {
        manifestPaths.add(canonicalRoot(manifest));
        return manifest;
      }
    } catch {
      // absent
    }
    return undefined;
  };

  for (const seed of rootsToSeed) {
    const rootManifest = addManifestIfExists(seed);
    if (rootManifest !== undefined) {
      try {
        const wsCfg = parseCargoWorkspaceConfig(fs.readFileSync(rootManifest, "utf8"));
        for (const exPat of wsCfg.exclude) {
          for (const dir of expandWorkspaceMemberPattern(seed, exPat)) {
            excludedDirs.add(canonicalRoot(dir));
          }
        }
        for (const memPat of wsCfg.members) {
          for (const dir of expandWorkspaceMemberPattern(seed, memPat)) {
            addManifestIfExists(dir);
          }
        }
      } catch {
        // unreadable root manifest
      }
    }
  }

  // Bounded walk for nested crate Cargo.toml files (e.g. non-workspace nested crates).
  const visitedDirs = new Set<string>();
  const walkManifests = (dir: string, depth: number): void => {
    if (depth > MAX_MANIFEST_WALK_DEPTH) {
      return;
    }
    const canonDir = canonicalRoot(dir);
    if (visitedDirs.has(canonDir) || excludedDirs.has(canonDir)) {
      return;
    }
    visitedDirs.add(canonDir);
    addManifestIfExists(canonDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(canonDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareCodeUnit(a.name, b.name));
    for (const ent of entries) {
      if (
        !ent.isDirectory() ||
        isIgnoredScanDir(ent.name, { skipHidden: true }) ||
        CARGO_EXTRA_SKIP_DIRS.has(ent.name.toLowerCase())
      ) {
        continue;
      }
      walkManifests(path.join(canonDir, ent.name), depth + 1);
    }
  };
  for (const seed of rootsToSeed) {
    walkManifests(seed, 0);
  }

  const crates: CargoCrateFeatures[] = [];
  const inactiveUnion = new Set<string>();
  const sortedManifests = [...manifestPaths].sort(compareCodeUnit);
  for (const manifestPath of sortedManifests) {
    let raw: string;
    try {
      raw = fs.readFileSync(manifestPath, "utf8");
    } catch {
      continue;
    }
    const parsed = parseCargoTomlFeatures(raw);
    const crateDir = canonicalRoot(path.dirname(manifestPath));
    crates.push({
      crateDir,
      manifestPath,
      declared: parsed.declared,
      active: parsed.active,
      inactive: parsed.inactive,
    });
    for (const feat of parsed.inactive) {
      inactiveUnion.add(feat);
    }
  }

  return {
    workspaceRoot: canonWs,
    inactiveFeatures: [...inactiveUnion].sort(compareCodeUnit),
    crates,
  };
}

// ---------------------------------------------------------------------------
// Rust lexer helpers & boolean `cfg(...)` / `cfg_attr(...)` evaluator
// ---------------------------------------------------------------------------

const RUST_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/;

function skipRustRawString(text: string, start: number): number {
  const prev = start > 0 ? text[start - 1] : "";
  if (/[A-Za-z0-9_]/.test(prev)) {
    return -1;
  }
  let rIdx = start;
  if ((text[start] === "b" || text[start] === "c") && text[start + 1] === "r") {
    rIdx = start + 1;
  }
  if (text[rIdx] !== "r") {
    return -1;
  }
  let k = rIdx + 1;
  while (k < text.length && text[k] === "#") {
    k += 1;
  }
  if (text[k] !== '"') {
    return -1;
  }
  const hashes = k - (rIdx + 1);
  let i = k + 1;
  while (i < text.length) {
    if (text[i] === '"') {
      let matched = true;
      for (let h = 1; h <= hashes; h++) {
        if (text[i + h] !== "#") {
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
  return text.length;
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

function skipRustAttribute(text: string, hashIdx: number, inner: boolean): number {
  if (text[hashIdx] !== "#") {
    return -1;
  }
  let i = hashIdx + 1;
  while (i < text.length && /\s/.test(text[i])) {
    i += 1;
  }
  if (inner) {
    if (text[i] !== "!") {
      return -1;
    }
    i += 1;
    while (i < text.length && /\s/.test(text[i])) {
      i += 1;
    }
  }
  if (text[i] !== "[") {
    return -1;
  }
  let depth = 1;
  i += 1;
  while (i < text.length && depth > 0) {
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
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
    i += 1;
  }
  return depth === 0 ? i : -1;
}

function skipRustDelimited(text: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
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
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) depth -= 1;
    i += 1;
  }
  return i;
}

function skipRustAngleBrackets(text: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length && depth > 0) {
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
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "(") {
      i = skipRustDelimited(text, i, "(", ")");
      continue;
    }
    if (ch === "[") {
      i = skipRustDelimited(text, i, "[", "]");
      continue;
    }
    if (ch === "{") {
      i = skipRustDelimited(text, i, "{", "}");
      continue;
    }
    if (ch === "-" && text[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "<") depth += 1;
    else if (ch === ">") depth -= 1;
    i += 1;
  }
  return i;
}

const CLOSURE_PARAM_INVALID_KEYWORDS = new Set([
  "let",
  "if",
  "else",
  "match",
  "while",
  "loop",
  "return",
  "break",
  "continue",
  "mod",
  "use",
  "struct",
  "enum",
  "trait",
  "impl",
  "fn",
]);

/** Skip a Rust closure parameter list `|...|` starting at `openIdx` (`|`),
 *  returning the index right after the matching closing `|` or `-1` if `|`
 *  cannot open a closure parameter list (e.g. a leading match-arm pipe
 *  `| Pat => ...`). */
function skipRustClosureParams(text: string, openIdx: number): number {
  if (text[openIdx] !== "|") {
    return -1;
  }
  if (text[openIdx + 1] === "|") {
    return openIdx + 2;
  }
  let i = openIdx + 1;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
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
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
    }
    if (ch === "(") {
      i = skipRustDelimited(text, i, "(", ")");
      continue;
    }
    if (ch === "[") {
      i = skipRustDelimited(text, i, "[", "]");
      continue;
    }
    if (ch === "{") {
      i = skipRustDelimited(text, i, "{", "}");
      continue;
    }
    if (ch === "<") {
      const end = skipRustAngleBracketsSafe(text, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (ch === "-" && text[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "=" && text[i + 1] === ">") {
      return -1;
    }
    if (ch === ";" || ch === ")" || ch === "]" || ch === "}") {
      return -1;
    }
    if (ch === "|") {
      return i + 1;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      if (ch === "r" && text[i + 1] === "#" && /[A-Za-z_]/.test(text[i + 2] ?? "")) {
        j = i + 3;
      }
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      if (CLOSURE_PARAM_INVALID_KEYWORDS.has(text.slice(i, j))) {
        return -1;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return -1;
}

function stripRustCommentsInExpr(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? src.length : nl + 1;
      out += " ";
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i = skipRustBlockComment(src, i);
      out += " ";
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(src, i);
      if (end >= 0) {
        out += src.slice(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(body, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      i = skipRustString(body, i);
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth -= 1;
    } else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  const tail = body.slice(start);
  if (tail.trim().length > 0 || parts.length === 0) {
    parts.push(tail);
  }
  return parts;
}

function parseRustStringLiteralValue(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unescapeTomlBasicString(s.slice(1, -1));
  }
  if (s.startsWith("r")) {
    let hashes = 0;
    while (1 + hashes < s.length && s[1 + hashes] === "#") {
      hashes += 1;
    }
    if (s[1 + hashes] === '"') {
      const closeDelim = `"${"#".repeat(hashes)}`;
      if (s.length >= 2 + hashes + closeDelim.length && s.endsWith(closeDelim)) {
        return s.slice(2 + hashes, s.length - closeDelim.length);
      }
    }
  }
  return undefined;
}

export type CfgEvalState = "active" | "inactive" | "maybe-inactive" | "unknown";

export interface CfgEvalResult {
  state: CfgEvalState;
  /** Feature names implicated in making this predicate inactive (or empty when active/unknown). */
  inactiveFeatures: string[];
  /** Every known declared feature name referenced anywhere in this predicate. */
  referencedFeatures: string[];
}

function uniqueSorted(items: readonly string[]): string[] {
  return [...new Set(items)].sort(compareCodeUnit);
}

/** Evaluate a Rust `cfg(...)` predicate against a crate's active and inactive
 *  feature sets using three-valued (+ maybe-inactive) boolean semantics. */
export function evaluateRustCfgExpr(
  rawExpr: string,
  activeFeatures: ReadonlySet<string>,
  inactiveFeatures: ReadonlySet<string>,
): CfgEvalResult {
  const expr = stripRustCommentsInExpr(rawExpr).trim();
  if (expr.length === 0) {
    return { state: "unknown", inactiveFeatures: [], referencedFeatures: [] };
  }

  const featureMatch = /^feature\s*=\s*([\s\S]+)$/.exec(expr);
  if (featureMatch !== null) {
    const featName = parseRustStringLiteralValue(featureMatch[1]);
    if (featName === undefined) {
      return { state: "unknown", inactiveFeatures: [], referencedFeatures: [] };
    }
    if (activeFeatures.has(featName)) {
      return { state: "active", inactiveFeatures: [], referencedFeatures: [featName] };
    }
    if (inactiveFeatures.has(featName)) {
      return { state: "inactive", inactiveFeatures: [featName], referencedFeatures: [featName] };
    }
    return { state: "unknown", inactiveFeatures: [], referencedFeatures: [] };
  }

  const notMatch = /^not\s*\(([\s\S]*)\)$/.exec(expr);
  if (notMatch !== null) {
    const inner = evaluateRustCfgExpr(notMatch[1], activeFeatures, inactiveFeatures);
    if (inner.state === "active") {
      return {
        state: "inactive",
        inactiveFeatures: inner.referencedFeatures,
        referencedFeatures: inner.referencedFeatures,
      };
    }
    if (inner.state === "inactive") {
      return {
        state: "active",
        inactiveFeatures: [],
        referencedFeatures: inner.referencedFeatures,
      };
    }
    return {
      state: "unknown",
      inactiveFeatures: [],
      referencedFeatures: inner.referencedFeatures,
    };
  }

  const allMatch = /^all\s*\(([\s\S]*)\)$/.exec(expr);
  if (allMatch !== null) {
    const parts = splitTopLevelCommas(allMatch[1]).filter((p) => p.trim().length > 0);
    if (parts.length === 0) {
      return { state: "active", inactiveFeatures: [], referencedFeatures: [] };
    }
    const evals = parts.map((p) => evaluateRustCfgExpr(p, activeFeatures, inactiveFeatures));
    const allRefs = uniqueSorted(evals.flatMap((e) => e.referencedFeatures));
    const definiteInactive = evals.filter((e) => e.state === "inactive");
    if (definiteInactive.length > 0) {
      return {
        state: "inactive",
        inactiveFeatures: uniqueSorted(definiteInactive.flatMap((e) => e.inactiveFeatures)),
        referencedFeatures: allRefs,
      };
    }
    const maybeInactive = evals.filter((e) => e.state === "maybe-inactive");
    if (maybeInactive.length > 0) {
      return {
        state: "maybe-inactive",
        inactiveFeatures: uniqueSorted(maybeInactive.flatMap((e) => e.inactiveFeatures)),
        referencedFeatures: allRefs,
      };
    }
    if (evals.every((e) => e.state === "active")) {
      return { state: "active", inactiveFeatures: [], referencedFeatures: allRefs };
    }
    return { state: "unknown", inactiveFeatures: [], referencedFeatures: allRefs };
  }

  const anyMatch = /^any\s*\(([\s\S]*)\)$/.exec(expr);
  if (anyMatch !== null) {
    const parts = splitTopLevelCommas(anyMatch[1]).filter((p) => p.trim().length > 0);
    if (parts.length === 0) {
      return { state: "inactive", inactiveFeatures: [], referencedFeatures: [] };
    }
    const evals = parts.map((p) => evaluateRustCfgExpr(p, activeFeatures, inactiveFeatures));
    const allRefs = uniqueSorted(evals.flatMap((e) => e.referencedFeatures));
    if (evals.some((e) => e.state === "active")) {
      return { state: "active", inactiveFeatures: [], referencedFeatures: allRefs };
    }
    const inactiveFeats = uniqueSorted(evals.flatMap((e) => e.inactiveFeatures));
    if (evals.every((e) => e.state === "inactive")) {
      return { state: "inactive", inactiveFeatures: inactiveFeats, referencedFeatures: allRefs };
    }
    if (inactiveFeats.length > 0) {
      return { state: "maybe-inactive", inactiveFeatures: inactiveFeats, referencedFeatures: allRefs };
    }
    return { state: "unknown", inactiveFeatures: [], referencedFeatures: allRefs };
  }

  return { state: "unknown", inactiveFeatures: [], referencedFeatures: [] };
}

interface AnalyzedCfgAttr {
  /** Gates the attached item/statement/block when set. */
  itemGuard?: { featureExpr: string; features: string[]; definiteInactive: boolean };
  /** Gates only the `#[cfg_attr(...)]` attribute's own argument list when set. */
  attrOnlyGuard?: { featureExpr: string; features: string[]; definiteInactive: boolean; argsRelStart: number; argsRelEnd: number };
  /** Value of `#[path = "..."]` when present. */
  pathAttr?: string;
}

function normalizeFeatureExpr(raw: string): string {
  return stripRustCommentsInExpr(raw).replace(/\s+/g, " ").trim();
}

function analyzeRustAttr(
  rawAttr: string,
  activeFeatures: ReadonlySet<string>,
  inactiveFeatures: ReadonlySet<string>,
): AnalyzedCfgAttr {
  const clean = stripRustCommentsInExpr(rawAttr);
  const openBracket = clean.indexOf("[");
  const closeBracket = clean.lastIndexOf("]");
  if (openBracket < 0 || closeBracket <= openBracket) {
    return {};
  }
  const inner = clean.slice(openBracket + 1, closeBracket).trim();

  const pathMatch = /^path\s*=\s*([\s\S]+)$/.exec(inner);
  if (pathMatch !== null) {
    const val = parseRustStringLiteralValue(pathMatch[1]);
    if (val !== undefined) {
      return { pathAttr: val };
    }
  }

  const cfgMatch = /^cfg\s*\(([\s\S]*)\)$/.exec(inner);
  if (cfgMatch !== null) {
    const expr = normalizeFeatureExpr(cfgMatch[1]);
    const evaluated = evaluateRustCfgExpr(expr, activeFeatures, inactiveFeatures);
    if (
      (evaluated.state === "inactive" || evaluated.state === "maybe-inactive") &&
      evaluated.inactiveFeatures.length > 0
    ) {
      return {
        itemGuard: {
          featureExpr: expr,
          features: evaluated.inactiveFeatures,
          definiteInactive: evaluated.state === "inactive",
        },
      };
    }
    return {};
  }

  const cfgAttrMatch = /^cfg_attr\s*\(([\s\S]*)\)$/.exec(inner);
  if (cfgAttrMatch !== null) {
    const args = splitTopLevelCommas(cfgAttrMatch[1]);
    if (args.length < 2) {
      return {};
    }
    const condExpr = normalizeFeatureExpr(args[0]);
    const condEval = evaluateRustCfgExpr(condExpr, activeFeatures, inactiveFeatures);
    const metaArgs = args.slice(1).map((a) => a.trim()).filter((a) => a.length > 0);

    // Check if any conditionally applied meta-item is itself `cfg(...)` that disables the item.
    for (const meta of metaArgs) {
      const nestedCfg = /^cfg\s*\(([\s\S]*)\)$/.exec(meta);
      if (nestedCfg === null) {
        continue;
      }
      const nestedExpr = normalizeFeatureExpr(nestedCfg[1]);
      const nestedEval = evaluateRustCfgExpr(nestedExpr, activeFeatures, inactiveFeatures);
      if (
        condEval.state !== "inactive" &&
        (nestedEval.state === "inactive" || nestedEval.state === "maybe-inactive") &&
        nestedEval.inactiveFeatures.length > 0
      ) {
        return {
          itemGuard: {
            featureExpr: nestedExpr,
            features: nestedEval.inactiveFeatures,
            definiteInactive: condEval.state === "active" && nestedEval.state === "inactive",
          },
        };
      }
      if (
        condEval.state === "active" &&
        condEval.referencedFeatures.length > 0 &&
        nestedEval.state === "inactive" &&
        nestedEval.inactiveFeatures.length === 0
      ) {
        return {
          itemGuard: {
            featureExpr: `cfg_attr(${condExpr}, cfg(${nestedExpr}))`,
            features: condEval.referencedFeatures,
            definiteInactive: true,
          },
        };
      }
    }

    // Otherwise, when `cond` is inactive/maybe-inactive, only the inner attribute
    // tokens of `#[cfg_attr(cond, ...)]` are gated, not the active item body below.
    if (
      (condEval.state === "inactive" || condEval.state === "maybe-inactive") &&
      condEval.inactiveFeatures.length > 0
    ) {
      const parenIdx = rawAttr.indexOf("(");
      const closeParenIdx = rawAttr.lastIndexOf(")");
      if (parenIdx >= 0 && closeParenIdx > parenIdx) {
        // Locate first top-level comma in rawAttr after `(`.
        let depth = 0;
        let commaIdx = -1;
        for (let k = parenIdx + 1; k < closeParenIdx; k++) {
          const ch = rawAttr[k];
          if (ch === "/" && rawAttr[k + 1] === "/") {
            const nl = rawAttr.indexOf("\n", k + 2);
            k = nl < 0 ? closeParenIdx : nl;
            continue;
          }
          if (ch === "/" && rawAttr[k + 1] === "*") {
            k = skipRustBlockComment(rawAttr, k) - 1;
            continue;
          }
          if (ch === "r" || ch === "b" || ch === "c") {
            const end = skipRustRawString(rawAttr, k);
            if (end >= 0) {
              k = end - 1;
              continue;
            }
          }
          if (ch === '"') {
            k = skipRustString(rawAttr, k) - 1;
            continue;
          }
          if (ch === "(" || ch === "[" || ch === "{") depth += 1;
          else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
          else if (ch === "," && depth === 0) {
            commaIdx = k;
            break;
          }
        }
        if (commaIdx > parenIdx) {
          return {
            attrOnlyGuard: {
              featureExpr: condExpr,
              features: condEval.inactiveFeatures,
              definiteInactive: condEval.state === "inactive",
              argsRelStart: commaIdx + 1,
              argsRelEnd: closeParenIdx,
            },
          };
        }
      }
    }
  }

  return {};
}

// ---------------------------------------------------------------------------
// Rust inactive-feature span scanner
// ---------------------------------------------------------------------------

const RUST_BRACE_ITEMS = new Set(["mod", "impl", "fn", "trait", "struct", "enum", "union", "macro_rules"]);
const RUST_SEMI_ITEMS = new Set(["static", "type", "use", "let"]);
const RUST_MODIFIERS = new Set(["pub", "unsafe", "async", "const", "default", "extern"]);

interface ActiveGuard {
  featureExpr: string;
  features: string[];
  definiteInactive: boolean;
  isTest?: boolean;
}

function mergeGuards(a: ActiveGuard | undefined, b: ActiveGuard): ActiveGuard {
  if (a === undefined) {
    return b;
  }
  const features = uniqueSorted([...a.features, ...b.features]);
  const featureExpr = a.featureExpr === b.featureExpr ? a.featureExpr : `all(${a.featureExpr}, ${b.featureExpr})`;
  const isTest = a.isTest === true || b.isTest === true;
  return {
    featureExpr,
    features,
    definiteInactive: a.definiteInactive || b.definiteInactive,
    ...(isTest ? { isTest: true } : {}),
  };
}

const MATCH_ARM_STOP_KEYWORDS = new Set([
  "fn",
  "struct",
  "enum",
  "trait",
  "impl",
  "mod",
  "use",
  "pub",
  "return",
  "break",
  "continue",
  "while",
  "loop",
  "match",
]);

type AwaitingKind = "brace-or-semi" | "brace-semi-or-comma" | "semi";
type AwaitingControl = "none" | "if" | "else" | "while" | "for" | "match" | "loop";

interface AwaitingState {
  depth: number;
  kind: AwaitingKind;
  guard: ActiveGuard;
  startOffset: number;
  startLine0: number;
  lastOffset: number;
  lastLine0: number;
  modKeyword: boolean;
  modName?: string;
  pathAttr?: string;
  isIf: boolean;
  control: AwaitingControl;
  pattern: boolean;
  sawFatArrow: boolean;
  expectExpr: boolean;
  allowClosurePipe: boolean;
}

const UNAMBIGUOUS_BLOCK_CONT_OPS = new Set([
  ".",
  "?",
  "+",
  "/",
  "%",
  "^",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  ">>",
  ">",
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "<<=",
  ">>=",
]);

const AMBIGUOUS_PREFIX_BLOCK_CONT_OPS = new Set(["-", "*", "&", "|", "||", "<", "<<"]);

function isBlockExprContinuation(
  tok: { kind: "word" | "punct"; text: string } | undefined,
  allowAmbiguousPrefixOps: boolean,
): boolean {
  if (tok === undefined) {
    return false;
  }
  if (tok.kind === "word") {
    return tok.text === "as";
  }
  if (UNAMBIGUOUS_BLOCK_CONT_OPS.has(tok.text)) {
    return true;
  }
  return allowAmbiguousPrefixOps && AMBIGUOUS_PREFIX_BLOCK_CONT_OPS.has(tok.text);
}

/** Locate every item, statement, block, match arm, field, `use`, or `cfg_attr`
 *  token span guarded by an inactive `#[cfg(...)]` / `#![cfg(...)]` /
 *  `#[cfg_attr(...)]` attribute in a Rust file. */
export function findRustInactiveCfgSpans(
  lines: readonly string[],
  activeFeatures: ReadonlySet<string>,
  inactiveFeatures: ReadonlySet<string>,
): RustInactiveCfgSpan[] {
  if (lines.length === 0 || (inactiveFeatures.size === 0 && activeFeatures.size === 0)) {
    return [];
  }
  const text = lines.join("\n");
  if (!text.includes("cfg")) {
    return [];
  }

  const spans: RustInactiveCfgSpan[] = [];
  const openSpans: Array<{
    startOffset: number;
    startLine0: number;
    depth: number;
    guard: ActiveGuard;
    isIfStmt: boolean;
  }> = [];
  const blockStartByDepth: Array<{ offset: number; line0: number }> = [];
  // Strictly increasing by `depth`, so nested `#[cfg]` inside `let`/`const`/block
  // initializers never clobbers an outer awaiting span.
  const awaitingStack: AwaitingState[] = [];

  let line0 = 0;
  let braceDepth = 0;
  let pendingDepth = -1;
  let pendingGuard: ActiveGuard | undefined;
  let pendingStartOffset = -1;
  let pendingStartLine0 = -1;
  let pendingPathAttr: string | undefined;
  let pendingSawConst = false;
  let pendingSawExtern = false;
  let pendingLastWord: string | undefined;

  const clearPending = (): void => {
    pendingDepth = -1;
    pendingGuard = undefined;
    pendingStartOffset = -1;
    pendingStartLine0 = -1;
    pendingPathAttr = undefined;
    pendingSawConst = false;
    pendingSawExtern = false;
    pendingLastWord = undefined;
  };

  const currentAwaiting = (): AwaitingState | undefined => {
    const top = awaitingStack[awaitingStack.length - 1];
    return top !== undefined && top.depth === braceDepth ? top : undefined;
  };

  const clearAwaiting = (): void => {
    const top = awaitingStack[awaitingStack.length - 1];
    if (top !== undefined && top.depth === braceDepth) {
      awaitingStack.pop();
    }
  };

  const enterAwaiting = (opts: {
    kind: AwaitingKind;
    guard: ActiveGuard;
    startOffset: number;
    startLine0: number;
    lastOffset: number;
    lastLine0: number;
    modKeyword?: boolean;
    pathAttr?: string;
    isIf?: boolean;
    control?: AwaitingControl;
    pattern?: boolean;
    expectExpr?: boolean;
    allowClosurePipe?: boolean;
  }): void => {
    const entry: AwaitingState = {
      depth: braceDepth,
      kind: opts.kind,
      guard: opts.guard,
      startOffset: opts.startOffset,
      startLine0: opts.startLine0,
      lastOffset: opts.lastOffset,
      lastLine0: opts.lastLine0,
      modKeyword: opts.modKeyword === true,
      modName: undefined,
      pathAttr: opts.pathAttr,
      isIf: opts.isIf === true,
      control: opts.control ?? "none",
      pattern: opts.pattern === true,
      sawFatArrow: false,
      expectExpr: opts.expectExpr === true,
      allowClosurePipe: opts.allowClosurePipe === true,
    };
    const top = awaitingStack[awaitingStack.length - 1];
    if (top !== undefined && top.depth === braceDepth) {
      awaitingStack[awaitingStack.length - 1] = entry;
    } else {
      awaitingStack.push(entry);
    }
  };

  const markAwaitingToken = (endOffset: number): void => {
    const top = currentAwaiting();
    if (top !== undefined) {
      top.lastOffset = endOffset;
      top.lastLine0 = line0;
    }
  };

  const clearAwaitingTransientFlags = (): void => {
    const top = currentAwaiting();
    if (top !== undefined) {
      top.expectExpr = false;
      top.allowClosurePipe = false;
    }
  };

  const countNewlines = (from: number, to: number): number => {
    let n = 0;
    for (let k = from; k < to; k++) {
      if (text[k] === "\n") n += 1;
    }
    return n;
  };

  const peekTokenAfter = (
    from: number,
  ): { kind: "word" | "punct"; text: string; start: number; end: number } | undefined => {
    let p = from;
    while (p < text.length) {
      const c = text[p];
      if (/\s/.test(c)) {
        p += 1;
        continue;
      }
      if (c === "/" && text[p + 1] === "/") {
        const nl = text.indexOf("\n", p + 2);
        if (nl < 0) return undefined;
        p = nl + 1;
        continue;
      }
      if (c === "/" && text[p + 1] === "*") {
        p = skipRustBlockComment(text, p);
        continue;
      }
      if (/[A-Za-z_]/.test(c)) {
        let j = p + 1;
        while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
          j += 1;
        }
        return { kind: "word", text: text.slice(p, j), start: p, end: j };
      }
      const three = text.slice(p, p + 3);
      if (three === "<<=" || three === ">>=") {
        return { kind: "punct", text: three, start: p, end: p + 3 };
      }
      const two = text.slice(p, p + 2);
      if (
        two === "=>" ||
        two === "::" ||
        two === "->" ||
        two === "&&" ||
        two === "||" ||
        two === "==" ||
        two === "!=" ||
        two === "<=" ||
        two === ">=" ||
        two === "<<" ||
        two === ">>" ||
        two === "+=" ||
        two === "-=" ||
        two === "*=" ||
        two === "/=" ||
        two === "%=" ||
        two === "&=" ||
        two === "|=" ||
        two === "^="
      ) {
        return { kind: "punct", text: two, start: p, end: p + 2 };
      }
      return { kind: "punct", text: c, start: p, end: p + 1 };
    }
    return undefined;
  };

  const peekWordAfter = (from: number): { word: string; start: number; end: number } | undefined => {
    const tok = peekTokenAfter(from);
    return tok !== undefined && tok.kind === "word" ? { word: tok.text, start: tok.start, end: tok.end } : undefined;
  };

  const hasMatchArmArrowAhead = (from: number, stopOnOpenBrace: boolean): boolean => {
    let p = from;
    while (p < text.length) {
      const c = text[p];
      if (/\s/.test(c)) {
        p += 1;
        continue;
      }
      if (c === "/" && text[p + 1] === "/") {
        const nl = text.indexOf("\n", p + 2);
        if (nl < 0) return false;
        p = nl + 1;
        continue;
      }
      if (c === "/" && text[p + 1] === "*") {
        p = skipRustBlockComment(text, p);
        continue;
      }
      if (c === "r" || c === "b" || c === "c") {
        const end = skipRustRawString(text, p);
        if (end >= 0) {
          p = end;
          continue;
        }
      }
      if (c === '"') {
        p = skipRustString(text, p);
        continue;
      }
      if (c === "'") {
        const m = RUST_CHAR_LIT_RE.exec(text.slice(p, p + 16));
        if (m !== null) {
          p += m[0].length;
          continue;
        }
      }
      if (c === "(") {
        p = skipRustDelimited(text, p, "(", ")");
        continue;
      }
      if (c === "[") {
        p = skipRustDelimited(text, p, "[", "]");
        continue;
      }
      if (c === "{") {
        if (stopOnOpenBrace) {
          return false;
        }
        p = skipRustDelimited(text, p, "{", "}");
        continue;
      }
      if (c === "=" && text[p + 1] === ">") {
        return true;
      }
      if (c === ";" || c === ")" || c === "]" || c === "}") {
        return false;
      }
      if (/[A-Za-z_]/.test(c)) {
        let j = p + 1;
        while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
          j += 1;
        }
        if (MATCH_ARM_STOP_KEYWORDS.has(text.slice(p, j))) {
          return false;
        }
        p = j;
        continue;
      }
      p += 1;
    }
    return false;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n") {
      line0 += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      line0 += 1;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = skipRustBlockComment(text, i);
      line0 += countNewlines(i, end);
      i = end;
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        const endLine0 = line0 + countNewlines(i, end);
        if (currentAwaiting() === undefined && pendingDepth === braceDepth && pendingGuard !== undefined && !pendingSawExtern) {
          enterAwaiting({
            kind: "brace-semi-or-comma",
            guard: pendingGuard,
            startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
            startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
            lastOffset: end,
            lastLine0: endLine0,
          });
          clearPending();
        } else {
          line0 = endLine0;
          markAwaitingToken(end);
          clearAwaitingTransientFlags();
        }
        line0 = endLine0;
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(text, i);
      const endLine0 = line0 + countNewlines(i, end);
      if (currentAwaiting() === undefined && pendingDepth === braceDepth && pendingGuard !== undefined && !pendingSawExtern) {
        enterAwaiting({
          kind: "brace-semi-or-comma",
          guard: pendingGuard,
          startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
          startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
          lastOffset: end,
          lastLine0: endLine0,
        });
        clearPending();
      } else {
        line0 = endLine0;
        markAwaitingToken(end);
        clearAwaitingTransientFlags();
      }
      line0 = endLine0;
      i = end;
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        const end = i + m[0].length;
        if (currentAwaiting() === undefined && pendingDepth === braceDepth && pendingGuard !== undefined) {
          enterAwaiting({
            kind: "brace-semi-or-comma",
            guard: pendingGuard,
            startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
            startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
            lastOffset: end,
            lastLine0: line0,
          });
          clearPending();
        } else {
          markAwaitingToken(end);
          clearAwaitingTransientFlags();
        }
        i = end;
        continue;
      }
      if (currentAwaiting() === undefined && pendingDepth === braceDepth && pendingGuard !== undefined) {
        const labelMatch = /^'[A-Za-z_][A-Za-z0-9_]*\s*:(?!:)/.exec(text.slice(i, i + 64));
        if (labelMatch !== null) {
          if (pendingStartOffset < 0) {
            pendingStartOffset = i;
            pendingStartLine0 = line0;
          }
          pendingLastWord = undefined;
          const end = i + labelMatch[0].length;
          line0 += countNewlines(i, end);
          i = end;
          continue;
        }
      }
    }
    if (ch === "#") {
      const attrEnd = skipRustAttribute(text, i, false);
      if (attrEnd > i) {
        const rawAttr = text.slice(i, attrEnd);
        const analyzed = analyzeRustAttr(rawAttr, activeFeatures, inactiveFeatures);
        if (analyzed.itemGuard !== undefined) {
          if (pendingDepth === braceDepth && pendingGuard !== undefined) {
            pendingGuard = mergeGuards(pendingGuard, analyzed.itemGuard);
          } else {
            pendingDepth = braceDepth;
            pendingGuard = analyzed.itemGuard;
            pendingStartOffset = -1;
            pendingStartLine0 = -1;
            pendingSawConst = false;
            pendingSawExtern = false;
            pendingLastWord = undefined;
          }
        }
        if (analyzed.pathAttr !== undefined) {
          pendingPathAttr = analyzed.pathAttr;
        }
        if (analyzed.attrOnlyGuard !== undefined) {
          const g = analyzed.attrOnlyGuard;
          const absStart = i + g.argsRelStart;
          const absEnd = i + g.argsRelEnd;
          const startL0 = line0 + countNewlines(i, absStart);
          const endL0 = startL0 + countNewlines(absStart, absEnd);
          spans.push({
            startOffset: absStart,
            endOffset: absEnd,
            startLine0: startL0,
            endLine0: endL0,
            featureExpr: g.featureExpr,
            features: g.features,
            definiteInactive: g.definiteInactive,
            attrTokensOnly: true,
          });
        }
        line0 += countNewlines(i, attrEnd);
        i = attrEnd;
        continue;
      }
      const innerEnd = skipRustAttribute(text, i, true);
      if (innerEnd > i) {
        if (pendingDepth === braceDepth) {
          clearPending();
        }
        const analyzed = analyzeRustAttr(text.slice(i, innerEnd), activeFeatures, inactiveFeatures);
        if (analyzed.itemGuard !== undefined) {
          if (braceDepth === 0) {
            return [
              {
                startOffset: 0,
                endOffset: text.length,
                startLine0: 0,
                endLine0: lines.length - 1,
                featureExpr: analyzed.itemGuard.featureExpr,
                features: analyzed.itemGuard.features,
                definiteInactive: analyzed.itemGuard.definiteInactive,
              },
            ];
          }
          const enclosingDepth = braceDepth - 1;
          const blockStart = blockStartByDepth[enclosingDepth] ?? { offset: i, line0 };
          openSpans.push({
            startOffset: blockStart.offset,
            startLine0: blockStart.line0,
            depth: enclosingDepth,
            guard: analyzed.itemGuard,
            isIfStmt: false,
          });
        }
        line0 += countNewlines(i, innerEnd);
        i = innerEnd;
        continue;
      }
    }

    if (ch === "(") {
      const top = currentAwaiting();
      if (top === undefined && pendingDepth === braceDepth && pendingGuard !== undefined) {
        const end = skipRustDelimited(text, i, "(", ")");
        const endLine0 = line0 + countNewlines(i, end);
        if (pendingLastWord === "pub") {
          // `pub(crate)` / `pub(super)` / `pub(in ...)` visibility modifier.
          pendingLastWord = undefined;
          line0 = endLine0;
          i = end;
          continue;
        }
        // Parenthesized expression `(target(7));` or tuple pattern `(a, b) => ...`.
        enterAwaiting({
          kind: "brace-semi-or-comma",
          guard: pendingGuard,
          startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
          startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
          lastOffset: end,
          lastLine0: endLine0,
        });
        clearPending();
        line0 = endLine0;
        i = end;
        continue;
      }
      if (top !== undefined) {
        const end = skipRustDelimited(text, i, "(", ")");
        line0 += countNewlines(i, end);
        markAwaitingToken(end);
        top.expectExpr = false;
        top.allowClosurePipe = false;
        i = end;
        continue;
      }
    }
    if (ch === "[") {
      const top = currentAwaiting();
      if (top === undefined && pendingDepth === braceDepth && pendingGuard !== undefined) {
        // Slice pattern `[1, x] => ...` or array literal `[target(), ...]`.
        const end = skipRustDelimited(text, i, "[", "]");
        const endLine0 = line0 + countNewlines(i, end);
        enterAwaiting({
          kind: "brace-semi-or-comma",
          guard: pendingGuard,
          startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
          startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
          lastOffset: end,
          lastLine0: endLine0,
        });
        clearPending();
        line0 = endLine0;
        i = end;
        continue;
      }
      if (top !== undefined) {
        const end = skipRustDelimited(text, i, "[", "]");
        line0 += countNewlines(i, end);
        markAwaitingToken(end);
        top.expectExpr = false;
        top.allowClosurePipe = false;
        i = end;
        continue;
      }
    }
    if (ch === "|") {
      const top = currentAwaiting();
      if (top === undefined && pendingDepth === braceDepth && pendingGuard !== undefined) {
        const end = skipRustClosureParams(text, i);
        const stepEnd = end > i ? end : i + 1;
        const endLine0 = line0 + countNewlines(i, stepEnd);
        enterAwaiting({
          kind: "brace-semi-or-comma",
          guard: pendingGuard,
          startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
          startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
          lastOffset: stepEnd,
          lastLine0: endLine0,
          expectExpr: end > i,
        });
        clearPending();
        line0 = endLine0;
        i = stepEnd;
        continue;
      }
      if (top !== undefined && top.kind === "brace-semi-or-comma" && top.allowClosurePipe) {
        const end = skipRustClosureParams(text, i);
        top.allowClosurePipe = false;
        if (end > i) {
          top.expectExpr = top.control === "none";
          line0 += countNewlines(i, end);
          markAwaitingToken(end);
          i = end;
          continue;
        }
        top.expectExpr = false;
      }
    }
    if (ch === "<") {
      const top = currentAwaiting();
      if (top !== undefined && top.kind === "brace-or-semi") {
        const end = skipRustAngleBrackets(text, i);
        line0 += countNewlines(i, end);
        markAwaitingToken(end);
        i = end;
        continue;
      }
      if (top === undefined && pendingDepth === braceDepth && pendingGuard !== undefined) {
        const end = skipRustAngleBracketsSafe(text, i);
        if (end > i) {
          const endLine0 = line0 + countNewlines(i, end);
          enterAwaiting({
            kind: "brace-semi-or-comma",
            guard: pendingGuard,
            startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
            startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
            lastOffset: end,
            lastLine0: endLine0,
          });
          clearPending();
          line0 = endLine0;
          i = end;
          continue;
        }
      }
      if (top !== undefined && top.kind === "brace-semi-or-comma") {
        const end = skipRustAngleBracketsSafe(text, i);
        if (end > i) {
          line0 += countNewlines(i, end);
          markAwaitingToken(end);
          top.expectExpr = false;
          top.allowClosurePipe = false;
          i = end;
          continue;
        }
      }
    }
    if (ch === "=" && text[i + 1] === ">") {
      const top = currentAwaiting();
      if (top !== undefined && top.kind === "brace-semi-or-comma") {
        top.sawFatArrow = true;
        top.expectExpr = true;
        top.allowClosurePipe = true;
      }
      markAwaitingToken(i + 2);
      i += 2;
      continue;
    }
    if (
      (ch === "=" && text[i + 1] === "=") ||
      (ch === "!" && text[i + 1] === "=") ||
      (ch === "<" && text[i + 1] === "=") ||
      (ch === ">" && text[i + 1] === "=") ||
      (ch === "&" && text[i + 1] === "&") ||
      (ch === "|" && text[i + 1] === "|") ||
      (ch === "-" && text[i + 1] === ">")
    ) {
      clearAwaitingTransientFlags();
      markAwaitingToken(i + 2);
      i += 2;
      continue;
    }
    if (ch === ":" && text[i + 1] === ":") {
      if (currentAwaiting() === undefined && pendingDepth === braceDepth && pendingGuard !== undefined) {
        enterAwaiting({
          kind: "brace-semi-or-comma",
          guard: pendingGuard,
          startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
          startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
          lastOffset: i + 2,
          lastLine0: line0,
        });
        clearPending();
      } else {
        clearAwaitingTransientFlags();
        markAwaitingToken(i + 2);
      }
      i += 2;
      continue;
    }
    if (ch === "=") {
      const top = currentAwaiting();
      if (top !== undefined) {
        if (top.pattern && (top.control === "if" || top.control === "while")) {
          top.pattern = false;
        }
        if (top.kind === "brace-semi-or-comma") {
          top.allowClosurePipe = true;
          top.expectExpr = top.control === "none";
        }
      }
      markAwaitingToken(i + 1);
      i += 1;
      continue;
    }
    if (ch === ":") {
      const top = currentAwaiting();
      if (top !== undefined && top.kind === "brace-semi-or-comma") {
        top.allowClosurePipe = true;
        top.expectExpr = top.control === "none";
      }
      markAwaitingToken(i + 1);
      i += 1;
      continue;
    }
    if (
      currentAwaiting() === undefined &&
      pendingDepth === braceDepth &&
      pendingGuard !== undefined &&
      (/[0-9]/.test(ch) || ch === "&" || ch === "*" || ch === "!" || ch === "-" || ch === ".")
    ) {
      enterAwaiting({
        kind: "brace-semi-or-comma",
        guard: pendingGuard,
        startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
        startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
        lastOffset: i + 1,
        lastLine0: line0,
      });
      clearPending();
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      if (ch === "r" && text[i + 1] === "#" && /[A-Za-z_]/.test(text[i + 2] ?? "")) {
        j = i + 3;
      }
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      const word = text.slice(i, j);
      const top = currentAwaiting();
      if (top === undefined) {
        if (pendingDepth === braceDepth && pendingGuard !== undefined) {
          const itemStartOffset = pendingStartOffset >= 0 ? pendingStartOffset : i;
          const itemStartLine0 = pendingStartLine0 >= 0 ? pendingStartLine0 : line0;
          const guard = pendingGuard;
          const pathAttr = pendingPathAttr;

          if (pendingSawExtern) {
            if (word === "fn") {
              enterAwaiting({
                kind: "brace-or-semi",
                guard,
                startOffset: itemStartOffset,
                startLine0: itemStartLine0,
                lastOffset: j,
                lastLine0: line0,
              });
              clearPending();
            } else if (word === "crate") {
              enterAwaiting({
                kind: "semi",
                guard,
                startOffset: itemStartOffset,
                startLine0: itemStartLine0,
                lastOffset: j,
                lastLine0: line0,
              });
              clearPending();
            } else {
              clearPending();
            }
          } else if (pendingSawConst) {
            if (word === "fn" || word === "trait" || word === "impl") {
              enterAwaiting({
                kind: "brace-or-semi",
                guard,
                startOffset: itemStartOffset,
                startLine0: itemStartLine0,
                lastOffset: j,
                lastLine0: line0,
              });
              clearPending();
            } else if (word === "unsafe" || word === "async" || word === "default") {
              pendingLastWord = undefined;
            } else if (word === "extern") {
              pendingSawExtern = true;
              pendingLastWord = undefined;
            } else {
              enterAwaiting({
                kind: "semi",
                guard,
                startOffset: itemStartOffset,
                startLine0: itemStartLine0,
                lastOffset: j,
                lastLine0: line0,
              });
              clearPending();
            }
          } else if (RUST_BRACE_ITEMS.has(word)) {
            enterAwaiting({
              kind: "brace-or-semi",
              guard,
              startOffset: itemStartOffset,
              startLine0: itemStartLine0,
              lastOffset: j,
              lastLine0: line0,
              modKeyword: word === "mod",
              pathAttr,
            });
            clearPending();
          } else if (RUST_SEMI_ITEMS.has(word)) {
            enterAwaiting({
              kind: "semi",
              guard,
              startOffset: itemStartOffset,
              startLine0: itemStartLine0,
              lastOffset: j,
              lastLine0: line0,
            });
            clearPending();
          } else if (word === "const") {
            if (pendingStartOffset < 0) {
              pendingStartOffset = i;
              pendingStartLine0 = line0;
            }
            pendingSawConst = true;
            pendingLastWord = undefined;
          } else if (word === "extern") {
            if (pendingStartOffset < 0) {
              pendingStartOffset = i;
              pendingStartLine0 = line0;
            }
            pendingSawExtern = true;
            pendingLastWord = undefined;
          } else if (RUST_MODIFIERS.has(word)) {
            if (pendingStartOffset < 0) {
              pendingStartOffset = i;
              pendingStartLine0 = line0;
            }
            pendingLastWord = word === "pub" ? "pub" : undefined;
          } else if (word === "if") {
            enterAwaiting({
              kind: "brace-semi-or-comma",
              guard,
              startOffset: itemStartOffset,
              startLine0: itemStartLine0,
              lastOffset: j,
              lastLine0: line0,
              isIf: true,
              control: "if",
            });
            clearPending();
          } else if (word === "while") {
            enterAwaiting({
              kind: "brace-semi-or-comma",
              guard,
              startOffset: itemStartOffset,
              startLine0: itemStartLine0,
              lastOffset: j,
              lastLine0: line0,
              control: "while",
            });
            clearPending();
          } else if (word === "for") {
            enterAwaiting({
              kind: "brace-semi-or-comma",
              guard,
              startOffset: itemStartOffset,
              startLine0: itemStartLine0,
              lastOffset: j,
              lastLine0: line0,
              control: "for",
              pattern: true,
            });
            clearPending();
          } else if (word === "match" || word === "loop") {
            enterAwaiting({
              kind: "brace-semi-or-comma",
              guard,
              startOffset: itemStartOffset,
              startLine0: itemStartLine0,
              lastOffset: j,
              lastLine0: line0,
              control: word,
            });
            clearPending();
          } else {
            const isExprPrefix = word === "return" || word === "break";
            enterAwaiting({
              kind: "brace-semi-or-comma",
              guard,
              startOffset: itemStartOffset,
              startLine0: itemStartLine0,
              lastOffset: j,
              lastLine0: line0,
              expectExpr: isExprPrefix,
              allowClosurePipe: word === "move" || isExprPrefix,
            });
            clearPending();
          }
        } else {
          pendingPathAttr = undefined;
        }
      } else {
        if (top.modKeyword && top.modName === undefined) {
          top.modName = word.startsWith("r#") ? word.slice(2) : word;
        }
        let nextExpectExpr = false;
        if ((top.control === "if" || top.control === "while") && word === "let") {
          top.pattern = true;
        } else if (top.control === "for" && word === "in") {
          top.pattern = false;
        } else if (top.control === "else" && word === "if") {
          top.control = "if";
          top.isIf = true;
        } else if (top.expectExpr && top.control === "none") {
          if (word === "if") {
            top.control = "if";
            top.isIf = true;
          } else if (word === "while") {
            top.control = "while";
          } else if (word === "for") {
            top.control = "for";
            top.pattern = true;
          } else if (word === "match" || word === "loop") {
            top.control = word;
          } else if (word === "return" || word === "break") {
            nextExpectExpr = true;
          }
        } else if (top.kind === "brace-semi-or-comma" && top.control === "none" && (word === "return" || word === "break")) {
          nextExpectExpr = true;
        }
        top.expectExpr = nextExpectExpr;
        top.allowClosurePipe =
          word === "move" || word === "async" || word === "return" || word === "break";
        markAwaitingToken(j);
      }
      i = j;
      continue;
    }

    if (ch === "{") {
      const top = currentAwaiting();
      if (top !== undefined && top.kind === "brace-semi-or-comma") {
        const blockEnd = skipRustDelimited(text, i, "{", "}");
        let isInlineSubBlock = top.pattern;
        if (!isInlineSubBlock) {
          const nextTok = peekTokenAfter(blockEnd);
          if (nextTok !== undefined) {
            if (!top.sawFatArrow && top.control === "none") {
              if (
                nextTok.text === "=>" ||
                (nextTok.text === "|" && hasMatchArmArrowAhead(nextTok.end, false)) ||
                (nextTok.kind === "word" && nextTok.text === "if" && hasMatchArmArrowAhead(nextTok.end, false))
              ) {
                isInlineSubBlock = true;
              }
            }
            if (
              !isInlineSubBlock &&
              isBlockExprContinuation(nextTok, top.control === "none" && !top.sawFatArrow)
            ) {
              isInlineSubBlock = true;
            }
          }
        }
        if (isInlineSubBlock) {
          line0 += countNewlines(i, blockEnd);
          markAwaitingToken(blockEnd);
          top.expectExpr = false;
          top.allowClosurePipe = false;
          i = blockEnd;
          continue;
        }
      } else if (
        top === undefined &&
        pendingDepth === braceDepth &&
        pendingGuard !== undefined &&
        !pendingSawExtern &&
        pendingLastWord !== "pub"
      ) {
        const blockEnd = skipRustDelimited(text, i, "{", "}");
        const nextTok = peekTokenAfter(blockEnd);
        if (isBlockExprContinuation(nextTok, false)) {
          const endLine0 = line0 + countNewlines(i, blockEnd);
          enterAwaiting({
            kind: "brace-semi-or-comma",
            guard: pendingGuard,
            startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
            startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
            lastOffset: blockEnd,
            lastLine0: endLine0,
          });
          clearPending();
          line0 = endLine0;
          i = blockEnd;
          continue;
        }
      }
      blockStartByDepth.push({ offset: i, line0 });
      if (top !== undefined && (top.kind === "brace-or-semi" || top.kind === "brace-semi-or-comma")) {
        openSpans.push({
          startOffset: top.startOffset >= 0 ? top.startOffset : i,
          startLine0: top.startLine0 >= 0 ? top.startLine0 : line0,
          depth: braceDepth,
          guard: top.guard,
          isIfStmt: top.isIf,
        });
        clearAwaiting();
        clearPending();
      } else if (pendingDepth === braceDepth && pendingGuard !== undefined) {
        openSpans.push({
          startOffset: pendingStartOffset >= 0 ? pendingStartOffset : i,
          startLine0: pendingStartLine0 >= 0 ? pendingStartLine0 : line0,
          depth: braceDepth,
          guard: pendingGuard,
          isIfStmt: false,
        });
        clearPending();
      } else if (top?.kind !== "semi" && pendingDepth === braceDepth) {
        clearPending();
      }
      braceDepth += 1;
      i += 1;
      continue;
    }

    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      blockStartByDepth.length = Math.min(blockStartByDepth.length, braceDepth);
      while (awaitingStack.length > 0 && awaitingStack[awaitingStack.length - 1].depth > braceDepth) {
        const popped = awaitingStack.pop()!;
        if ((popped.kind === "semi" || popped.kind === "brace-semi-or-comma") && popped.startOffset >= 0) {
          spans.push({
            startOffset: popped.startOffset,
            endOffset: popped.lastOffset >= 0 ? popped.lastOffset : i,
            startLine0: popped.startLine0,
            endLine0: popped.lastLine0 >= 0 ? popped.lastLine0 : line0,
            featureExpr: popped.guard.featureExpr,
            features: popped.guard.features,
            definiteInactive: popped.guard.definiteInactive,
          });
        }
      }
      const outerTop = currentAwaiting();
      if (outerTop !== undefined) {
        outerTop.lastOffset = i + 1;
        outerTop.lastLine0 = line0;
        outerTop.expectExpr = false;
        outerTop.allowClosurePipe = false;
      }
      while (openSpans.length > 0 && openSpans[openSpans.length - 1].depth >= braceDepth) {
        const popped = openSpans.pop()!;
        if (popped.isIfStmt) {
          const nextW = peekWordAfter(i + 1);
          if (nextW !== undefined && nextW.word === "else") {
            enterAwaiting({
              kind: "brace-semi-or-comma",
              guard: popped.guard,
              startOffset: popped.startOffset,
              startLine0: popped.startLine0,
              lastOffset: i + 1,
              lastLine0: line0,
              isIf: false,
              control: "else",
            });
            continue;
          }
        }
        spans.push({
          startOffset: popped.startOffset,
          endOffset: i + 1,
          startLine0: popped.startLine0,
          endLine0: line0,
          featureExpr: popped.guard.featureExpr,
          features: popped.guard.features,
          definiteInactive: popped.guard.definiteInactive,
        });
      }
      if (pendingDepth >= braceDepth) {
        clearPending();
      } else {
        pendingPathAttr = undefined;
      }
      i += 1;
      continue;
    }

    if (ch === ",") {
      const top = currentAwaiting();
      if (top !== undefined && top.kind === "brace-semi-or-comma") {
        if (top.startOffset >= 0) {
          spans.push({
            startOffset: top.startOffset,
            endOffset: i + 1,
            startLine0: top.startLine0,
            endLine0: line0,
            featureExpr: top.guard.featureExpr,
            features: top.guard.features,
            definiteInactive: top.guard.definiteInactive,
          });
        }
        clearAwaiting();
      }
      if (pendingDepth === braceDepth) {
        clearPending();
      } else {
        pendingPathAttr = undefined;
      }
      i += 1;
      continue;
    }

    if (ch === ")" || ch === "]") {
      const top = currentAwaiting();
      if (top !== undefined && top.kind === "brace-semi-or-comma") {
        if (top.startOffset >= 0) {
          spans.push({
            startOffset: top.startOffset,
            endOffset: top.lastOffset >= 0 ? top.lastOffset : i,
            startLine0: top.startLine0,
            endLine0: top.lastLine0 >= 0 ? top.lastLine0 : line0,
            featureExpr: top.guard.featureExpr,
            features: top.guard.features,
            definiteInactive: top.guard.definiteInactive,
          });
        }
        clearAwaiting();
      }
      if (pendingDepth === braceDepth) {
        clearPending();
      }
      i += 1;
      continue;
    }

    if (ch === ";") {
      const top = currentAwaiting();
      if (top !== undefined) {
        if (top.startOffset >= 0) {
          spans.push({
            startOffset: top.startOffset,
            endOffset: i + 1,
            startLine0: top.startLine0,
            endLine0: line0,
            featureExpr: top.guard.featureExpr,
            features: top.guard.features,
            definiteInactive: top.guard.definiteInactive,
            ...(top.modKeyword && top.modName !== undefined
              ? {
                  externalModName: top.modName,
                  ...(top.pathAttr !== undefined ? { externalModPathAttr: top.pathAttr } : {}),
                }
              : {}),
          });
        }
        clearAwaiting();
      }
      if (pendingDepth === braceDepth) {
        clearPending();
      } else {
        pendingPathAttr = undefined;
      }
      i += 1;
      continue;
    }

    clearAwaitingTransientFlags();
    markAwaitingToken(i + 1);
    i += 1;
  }

  while (openSpans.length > 0) {
    const popped = openSpans.pop()!;
    spans.push({
      startOffset: popped.startOffset,
      endOffset: text.length,
      startLine0: popped.startLine0,
      endLine0: lines.length - 1,
      featureExpr: popped.guard.featureExpr,
      features: popped.guard.features,
      definiteInactive: popped.guard.definiteInactive,
    });
  }
  while (awaitingStack.length > 0) {
    const popped = awaitingStack.pop()!;
    if ((popped.kind === "semi" || popped.kind === "brace-semi-or-comma") && popped.startOffset >= 0) {
      spans.push({
        startOffset: popped.startOffset,
        endOffset: popped.lastOffset >= 0 ? popped.lastOffset : text.length,
        startLine0: popped.startLine0,
        endLine0: popped.lastLine0 >= 0 ? popped.lastLine0 : lines.length - 1,
        featureExpr: popped.guard.featureExpr,
        features: popped.guard.features,
        definiteInactive: popped.guard.definiteInactive,
      });
    }
  }
  return spans;
}

// ---------------------------------------------------------------------------
// Token matching inside inactive spans & workspace `.rs` scanning
// ---------------------------------------------------------------------------

interface RustToken {
  kind: "ident" | "punct";
  text: string;
  bareIdent?: string;
  line0: number;
}

const CALLER_NON_VALUE_PREV = new Set([
  "fn",
  "let",
  "mut",
  "ref",
  "const",
  "static",
  "struct",
  "enum",
  "trait",
  "type",
  "mod",
  "pub",
  "impl",
  "crate",
  "super",
  "as",
  "for",
  ".",
]);

const CALLER_VALUE_PREV_TOKENS = new Set([
  "=",
  "(",
  ",",
  "[",
  "=>",
  "return",
  "{",
  "?",
  "&&",
  "||",
  "if",
  "else",
  "match",
]);

const CALLER_VALUE_NEXT_TOKENS = new Set([")", ",", ";", "]", "}", "as"]);

function tokenizeRustSpan(slice: string, startLine0: number, skipAttributes: boolean): RustToken[] {
  const tokens: RustToken[] = [];
  let line0 = startLine0;
  let i = 0;

  const countNl = (from: number, to: number): number => {
    let n = 0;
    for (let k = from; k < to; k++) {
      if (slice[k] === "\n") n += 1;
    }
    return n;
  };

  while (i < slice.length) {
    const ch = slice[i];
    if (ch === "\n") {
      line0 += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && slice[i + 1] === "/") {
      const nl = slice.indexOf("\n", i + 2);
      if (nl < 0) break;
      line0 += 1;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && slice[i + 1] === "*") {
      const end = skipRustBlockComment(slice, i);
      line0 += countNl(i, end);
      i = end;
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(slice, i);
      if (end >= 0) {
        line0 += countNl(i, end);
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      const end = skipRustString(slice, i);
      line0 += countNl(i, end);
      i = end;
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(slice.slice(i, i + 16));
      if (m !== null) {
        i += m[0].length;
        continue;
      }
      // Lifetime token `'a`: skip identifier part so `'a` never collides with ident `a`.
      if (/[A-Za-z_]/.test(slice[i + 1] ?? "")) {
        let j = i + 2;
        while (j < slice.length && /[A-Za-z0-9_]/.test(slice[j])) {
          j += 1;
        }
        i = j;
        continue;
      }
      i += 1;
      continue;
    }
    if (skipAttributes && ch === "#") {
      const outerEnd = skipRustAttribute(slice, i, false);
      if (outerEnd > i) {
        line0 += countNl(i, outerEnd);
        i = outerEnd;
        continue;
      }
      const innerEnd = skipRustAttribute(slice, i, true);
      if (innerEnd > i) {
        line0 += countNl(i, innerEnd);
        i = innerEnd;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      let isRaw = false;
      if (ch === "r" && slice[i + 1] === "#" && /[A-Za-z_]/.test(slice[i + 2] ?? "")) {
        isRaw = true;
        j = i + 3;
      }
      while (j < slice.length && /[A-Za-z0-9_]/.test(slice[j])) {
        j += 1;
      }
      const text = slice.slice(i, j);
      tokens.push({
        kind: "ident",
        text,
        bareIdent: isRaw ? text.slice(2) : text,
        line0,
      });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < slice.length && /[A-Za-z0-9_.]/.test(slice[j])) {
        j += 1;
      }
      i = j;
      continue;
    }
    const two = slice.slice(i, i + 2);
    if (two === "::" || two === "=>" || two === "->" || two === "&&" || two === "||" || two === "==" || two === "!=") {
      tokens.push({ kind: "punct", text: two, line0 });
      i += 2;
      continue;
    }
    tokens.push({ kind: "punct", text: ch, line0 });
    i += 1;
  }
  return tokens;
}

function findMatchingLinesInSpan(
  text: string,
  span: RustInactiveCfgSpan,
  bareTarget: string,
  mode: "callers" | "refs",
): number[] {
  const slice = text.slice(span.startOffset, span.endOffset);
  if (!slice.includes(bareTarget)) {
    return [];
  }
  const tokens = tokenizeRustSpan(slice, span.startLine0, span.attrTokensOnly !== true);
  const matchedLines = new Set<number>();
  let inUseStmt = false;

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (tok.kind === "ident" && tok.text === "use") {
      // Rust 2024 precise-capturing `impl Trait + use<'a>` is a return-type
      // capture list, never a `use ...;` import statement.
      const nextTok = tokens[idx + 1];
      if (!(nextTok !== undefined && nextTok.kind === "punct" && nextTok.text === "<")) {
        inUseStmt = true;
      }
      continue;
    }
    if (tok.kind === "punct" && tok.text === ";") {
      inUseStmt = false;
      continue;
    }
    if (tok.kind !== "ident" || tok.bareIdent !== bareTarget) {
      continue;
    }

    if (mode === "refs") {
      matchedLines.add(tok.line0);
      continue;
    }

    // `callers` mode: skip `use` imports and declarations; match calls and fn-value uses.
    if (inUseStmt) {
      continue;
    }
    const prev = idx > 0 ? tokens[idx - 1] : undefined;
    const next = idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
    const next2 = idx + 2 < tokens.length ? tokens[idx + 2] : undefined;

    if (prev !== undefined && prev.kind === "ident" && prev.text === "fn") {
      continue;
    }
    // Direct / method / path call: `sym(`, `.sym(`, `::sym(`
    if (next !== undefined && next.kind === "punct" && next.text === "(") {
      matchedLines.add(tok.line0);
      continue;
    }
    // Turbofish call or fn item: `sym::<...>`
    if (
      next !== undefined &&
      next.kind === "punct" &&
      next.text === "::" &&
      next2 !== undefined &&
      next2.kind === "punct" &&
      next2.text === "<"
    ) {
      matchedLines.add(tok.line0);
      continue;
    }
    // Qualified path fn value: `crate::sym` (not followed by `::`, `{`, `:`)
    if (
      prev !== undefined &&
      prev.kind === "punct" &&
      prev.text === "::" &&
      (next === undefined || (next.text !== "::" && next.text !== "{" && next.text !== ":"))
    ) {
      matchedLines.add(tok.line0);
      continue;
    }
    // Bare fn value in expression position: `map(sym)`, `let f = sym;`
    if (
      prev !== undefined &&
      !CALLER_NON_VALUE_PREV.has(prev.text) &&
      CALLER_VALUE_PREV_TOKENS.has(prev.text) &&
      next !== undefined &&
      CALLER_VALUE_NEXT_TOKENS.has(next.text)
    ) {
      matchedLines.add(tok.line0);
    }
  }

  return [...matchedLines].sort((a, b) => a - b);
}

interface InlineModFrame {
  name: string;
  pathAttr?: string;
  isCfgTest: boolean;
}

interface RustExternalModDecl {
  modName: string;
  pathAttr?: string;
  modStack: Array<{ name: string; pathAttr?: string }>;
  offset: number;
  hasCfgTest: boolean;
}

function parseModMetaAttr(rawAttr: string): { pathAttr?: string; isCfgTest: boolean } {
  const clean = stripRustCommentsInExpr(rawAttr);
  const openBracket = clean.indexOf("[");
  const closeBracket = clean.lastIndexOf("]");
  if (openBracket < 0 || closeBracket <= openBracket) {
    return { isCfgTest: false };
  }
  const inner = clean.slice(openBracket + 1, closeBracket).trim();
  const pathMatch = /^path\s*=\s*([\s\S]+)$/.exec(inner);
  if (pathMatch !== null) {
    const val = parseRustStringLiteralValue(pathMatch[1]);
    if (val !== undefined) {
      return { pathAttr: val, isCfgTest: false };
    }
  }
  const cfgMatch = /^cfg\s*\(([\s\S]*)\)$/.exec(inner);
  if (cfgMatch !== null && isRustCfgTestPredicate(cfgMatch[1])) {
    return { isCfgTest: true };
  }
  return { isCfgTest: false };
}

/** Lexically locate every external `mod <name>;` declaration in a Rust source
 *  file, preserving enclosing inline `mod <outer> { ... }` path stacks,
 *  `#[path = "..."]` overrides, and `#[cfg(test)]` / `#![cfg(test)]` ancestry. */
function findRustExternalModDecls(text: string): RustExternalModDecl[] {
  if (!text.includes("mod")) {
    return [];
  }
  const decls: RustExternalModDecl[] = [];
  const blockStack: Array<{ inlineMod?: InlineModFrame }> = [];
  const modStack: InlineModFrame[] = [];
  let braceDepth = 0;
  let fileCfgTest = false;

  let pendingPathAttr: string | undefined;
  let pendingCfgTest = false;
  let pendingModKeyword = false;
  let pendingModName: string | undefined;
  let pendingModOffset = -1;
  let pendingModDepth = -1;
  let pendingLastWord: string | undefined;

  const resetPending = (): void => {
    pendingPathAttr = undefined;
    pendingCfgTest = false;
    pendingModKeyword = false;
    pendingModName = undefined;
    pendingModOffset = -1;
    pendingModDepth = -1;
    pendingLastWord = undefined;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipRustBlockComment(text, i);
      continue;
    }
    if (ch === "r" || ch === "b" || ch === "c") {
      const end = skipRustRawString(text, i);
      if (end >= 0) {
        resetPending();
        i = end;
        continue;
      }
    }
    if (ch === '"') {
      resetPending();
      i = skipRustString(text, i);
      continue;
    }
    if (ch === "'") {
      const m = RUST_CHAR_LIT_RE.exec(text.slice(i, i + 16));
      if (m !== null) {
        resetPending();
        i += m[0].length;
        continue;
      }
    }
    if (ch === "#") {
      const outerEnd = skipRustAttribute(text, i, false);
      if (outerEnd > i) {
        const meta = parseModMetaAttr(text.slice(i, outerEnd));
        if (meta.pathAttr !== undefined) {
          pendingPathAttr = meta.pathAttr;
        }
        if (meta.isCfgTest) {
          pendingCfgTest = true;
        }
        pendingLastWord = undefined;
        i = outerEnd;
        continue;
      }
      const innerEnd = skipRustAttribute(text, i, true);
      if (innerEnd > i) {
        const meta = parseModMetaAttr(text.slice(i, innerEnd));
        if (braceDepth === 0) {
          if (meta.isCfgTest) {
            fileCfgTest = true;
          }
        } else {
          const top = blockStack[blockStack.length - 1];
          if (top?.inlineMod !== undefined) {
            if (meta.isCfgTest) {
              top.inlineMod.isCfgTest = true;
            }
            if (meta.pathAttr !== undefined) {
              top.inlineMod.pathAttr = meta.pathAttr;
            }
          }
        }
        resetPending();
        i = innerEnd;
        continue;
      }
    }
    if (ch === "(") {
      const end = skipRustDelimited(text, i, "(", ")");
      if (pendingLastWord === "pub") {
        pendingLastWord = undefined;
      } else {
        resetPending();
      }
      i = end;
      continue;
    }
    if (ch === "[") {
      resetPending();
      i = skipRustDelimited(text, i, "[", "]");
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      let isRaw = false;
      if (ch === "r" && text[i + 1] === "#" && /[A-Za-z_]/.test(text[i + 2] ?? "")) {
        isRaw = true;
        j = i + 3;
      }
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) {
        j += 1;
      }
      const word = text.slice(i, j);
      if (pendingModKeyword && pendingModDepth === braceDepth && pendingModName === undefined) {
        pendingModName = isRaw ? word.slice(2) : word;
        pendingLastWord = undefined;
      } else if (!isRaw && word === "pub") {
        pendingLastWord = "pub";
      } else if (!isRaw && word === "unsafe") {
        pendingLastWord = undefined;
      } else if (!isRaw && word === "mod") {
        pendingModKeyword = true;
        pendingModName = undefined;
        pendingModOffset = i;
        pendingModDepth = braceDepth;
        pendingLastWord = undefined;
      } else {
        resetPending();
      }
      i = j;
      continue;
    }
    if (ch === "{") {
      if (pendingModKeyword && pendingModDepth === braceDepth && pendingModName !== undefined) {
        const frame: InlineModFrame = {
          name: pendingModName,
          ...(pendingPathAttr !== undefined ? { pathAttr: pendingPathAttr } : {}),
          isCfgTest: pendingCfgTest,
        };
        blockStack.push({ inlineMod: frame });
        modStack.push(frame);
      } else {
        blockStack.push({});
      }
      resetPending();
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      const popped = blockStack.pop();
      if (popped?.inlineMod !== undefined) {
        modStack.pop();
      }
      resetPending();
      i += 1;
      continue;
    }
    if (ch === ";") {
      if (pendingModKeyword && pendingModDepth === braceDepth && pendingModName !== undefined) {
        decls.push({
          modName: pendingModName,
          ...(pendingPathAttr !== undefined ? { pathAttr: pendingPathAttr } : {}),
          modStack: modStack.map((m) => ({
            name: m.name,
            ...(m.pathAttr !== undefined ? { pathAttr: m.pathAttr } : {}),
          })),
          offset: pendingModOffset,
          hasCfgTest: fileCfgTest || pendingCfgTest || modStack.some((m) => m.isCfgTest),
        });
      }
      resetPending();
      i += 1;
      continue;
    }
    resetPending();
    i += 1;
  }
  return decls;
}

function resolveExternalModFile(
  parentFile: string,
  modName: string,
  pathAttr?: string,
  modStack: ReadonlyArray<{ name: string; pathAttr?: string }> = [],
): string | undefined {
  const parentDir = path.dirname(parentFile);
  const base = path.basename(parentFile);
  const isDirRoot = base === "lib.rs" || base === "main.rs" || base === "mod.rs";
  const baseRoots = isDirRoot
    ? [parentDir]
    : [path.join(parentDir, path.basename(parentFile, ".rs")), parentDir];

  const resolvedDirs: string[] = [];
  for (const rootDir of baseRoots) {
    let cur = rootDir;
    for (const frame of modStack) {
      cur = frame.pathAttr !== undefined ? path.resolve(cur, frame.pathAttr) : path.join(cur, frame.name);
    }
    if (!resolvedDirs.includes(cur)) {
      resolvedDirs.push(cur);
    }
  }

  const candidates: string[] = [];
  if (pathAttr !== undefined) {
    for (const dir of resolvedDirs) {
      candidates.push(path.resolve(dir, pathAttr));
    }
    if (modStack.length > 0) {
      candidates.push(path.resolve(parentDir, pathAttr));
    }
  } else {
    for (const dir of resolvedDirs) {
      candidates.push(path.join(dir, `${modName}.rs`), path.join(dir, modName, "mod.rs"));
    }
  }

  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isFile()) {
        return canonicalRoot(cand);
      }
    } catch {
      // continue
    }
  }
  return undefined;
}

function collectWorkspaceRsFiles(roots: readonly string[]): { files: string[]; skippedFiles: number } {
  const files = new Set<string>();
  const visitedDirs = new Set<string>();
  let skippedFiles = 0;

  const walk = (dir: string): void => {
    if (files.size >= MAX_SCAN_RS_FILES) {
      return;
    }
    const canonDir = canonicalRoot(dir);
    if (visitedDirs.has(canonDir)) {
      return;
    }
    visitedDirs.add(canonDir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(canonDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareCodeUnit(a.name, b.name));
    for (const ent of entries) {
      if (files.size >= MAX_SCAN_RS_FILES) {
        skippedFiles += 1;
        return;
      }
      if (ent.name.startsWith(".") && ent.isDirectory()) {
        continue;
      }
      const full = path.join(canonDir, ent.name);
      if (ent.isDirectory()) {
        if (
          isIgnoredScanDir(ent.name, { skipHidden: true }) ||
          CARGO_EXTRA_SKIP_DIRS.has(ent.name.toLowerCase())
        ) {
          continue;
        }
        walk(full);
        continue;
      }
      if (!ent.name.endsWith(".rs")) {
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        skippedFiles += 1;
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      if (stat.size > MAX_RS_FILE_BYTES) {
        skippedFiles += 1;
        continue;
      }
      files.add(canonicalRoot(full));
    }
  };

  for (const root of roots) {
    walk(root);
  }
  return { files: [...files].sort(compareCodeUnit), skippedFiles };
}

function bareRustSymbolName(symbol: string): string {
  const segs = symbol.split(/::|\./).filter((s) => s.length > 0);
  const leaf = segs.length > 0 ? segs[segs.length - 1] : symbol;
  return leaf.startsWith("r#") && leaf.length > 2 ? leaf.slice(2) : leaf;
}

function featureSetsForFile(
  filePath: string,
  cargo: CargoOptionalFeatures,
): { active: Set<string>; inactive: Set<string> } {
  let bestCrate: CargoCrateFeatures | undefined;
  for (const crate of cargo.crates) {
    if (isInsideWorkspace(filePath, crate.crateDir)) {
      if (bestCrate === undefined || crate.crateDir.length > bestCrate.crateDir.length) {
        bestCrate = crate;
      }
    }
  }
  if (bestCrate !== undefined) {
    const active = new Set<string>(bestCrate.active);
    const inactive = new Set<string>(bestCrate.inactive);
    // Include workspace-wide inactive features not explicitly active in this crate
    // (covers crates that inherit or mirror workspace feature names).
    for (const feat of cargo.inactiveFeatures) {
      if (!active.has(feat)) {
        inactive.add(feat);
      }
    }
    return { active, inactive };
  }
  return {
    active: new Set<string>(),
    inactive: new Set<string>(cargo.inactiveFeatures),
  };
}

function sliceCandidateWindow(
  lines: readonly string[],
  line0: number,
  contextLines: number,
): { startLine: number; endLine: number; text: string } {
  const ctx = Math.max(0, Math.floor(contextLines));
  let start0 = Math.max(0, line0 - ctx);
  let end0 = Math.min(lines.length - 1, line0 + ctx);
  while (start0 < line0 && lines[start0].trim() === "") {
    start0 += 1;
  }
  while (end0 > line0 && lines[end0].trim() === "") {
    end0 -= 1;
  }
  return {
    startLine: start0 + 1,
    endLine: end0 + 1,
    text: lines.slice(start0, end0 + 1).join("\n"),
  };
}

function hasAnyCargoFeatures(cargo: CargoOptionalFeatures): boolean {
  return (
    cargo.inactiveFeatures.length > 0 ||
    cargo.crates.some((c) => c.active.length > 0 || c.inactive.length > 0)
  );
}

/** Scan a Rust workspace for inactive `#[cfg(feature = "...")]` candidates for
 *  `options.targetSymbol`. No-ops immediately (zero `.rs` reads) when the
 *  workspace declares zero Cargo features (active or inactive). */
export function scanInactiveRustFeatureCandidates(options: ScanInactiveRustOptions): ScanInactiveRustResult {
  const workspaceRoot = canonicalRoot(options.workspaceRoot);
  const projectRoot = options.projectRoot !== undefined ? canonicalRoot(options.projectRoot) : undefined;
  const targetFile = canonicalRoot(options.targetFile);
  const cargo = options.cargoFeatures ?? discoverCargoOptionalFeatures(workspaceRoot, projectRoot);

  if (!hasAnyCargoFeatures(cargo)) {
    return {
      workspaceInactiveFeatures: [],
      candidates: [],
      truncatedCount: 0,
      truncatedFeatures: [],
      filteredTestCount: 0,
      filteredTestFeatures: [],
      skippedFiles: 0,
    };
  }

  const bareTarget = bareRustSymbolName(options.targetSymbol);
  if (bareTarget.length === 0) {
    return {
      workspaceInactiveFeatures: cargo.inactiveFeatures,
      candidates: [],
      truncatedCount: 0,
      truncatedFeatures: [],
      filteredTestCount: 0,
      filteredTestFeatures: [],
      skippedFiles: 0,
    };
  }

  const scanRoots = [workspaceRoot];
  if (projectRoot !== undefined && !isInsideWorkspace(projectRoot, workspaceRoot)) {
    scanRoots.push(projectRoot);
  }
  const { files, skippedFiles: initialSkipped } = collectWorkspaceRsFiles(scanRoots);
  let skippedFiles = initialSkipped;
  const lineCache = options.lineCache ?? new Map<string, readonly string[] | undefined>();
  const rustCfgTestCache = new Map<string, LineSpan0[]>();

  const readLinesFor = (filePath: string): readonly string[] | undefined => {
    if (lineCache.has(filePath)) {
      return lineCache.get(filePath);
    }
    try {
      const lines = splitNormalizedLines(fs.readFileSync(filePath, "utf8"));
      lineCache.set(filePath, lines);
      return lines;
    } catch {
      lineCache.set(filePath, undefined);
      skippedFiles += 1;
      return undefined;
    }
  };

  // Pass 1: compute per-file inactive `#[cfg]` spans and propagate external
  // `#[cfg(feature = "...")] mod foo;` guards to their child module files.
  const spansByFile = new Map<string, RustInactiveCfgSpan[]>();
  const externalModGuardByFile = new Map<string, ActiveGuard>();
  const fileTexts = new Map<string, string>();

  for (const filePath of files) {
    const lines = readLinesFor(filePath);
    if (lines === undefined || lines.length === 0) {
      continue;
    }
    const text = lines.join("\n");
    if (!text.includes("cfg")) {
      continue;
    }
    fileTexts.set(filePath, text);
    const { active, inactive } = featureSetsForFile(filePath, cargo);
    if (inactive.size === 0 && active.size === 0) {
      continue;
    }
    const spans = findRustInactiveCfgSpans(lines, active, inactive);
    if (spans.length === 0) {
      continue;
    }
    spansByFile.set(filePath, spans);
    // Propagate guards to external `mod child;` declarations covered by any
    // inactive span (direct `#[cfg(...)] mod child;`, file-level `#![cfg(...)]`,
    // or inline `#[cfg(...)] mod outer { mod child; }`).
    for (const decl of findRustExternalModDecls(text)) {
      let coveringGuard: ActiveGuard | undefined;
      for (const span of spans) {
        if (span.attrTokensOnly === true) {
          continue;
        }
        if (decl.offset >= span.startOffset && decl.offset < span.endOffset) {
          coveringGuard = mergeGuards(coveringGuard, {
            featureExpr: span.featureExpr,
            features: span.features,
            definiteInactive: span.definiteInactive === true,
            ...(decl.hasCfgTest || isRustCfgTestPredicate(span.featureExpr) ? { isTest: true } : {}),
          });
        }
      }
      if (coveringGuard === undefined) {
        continue;
      }
      const modFile = resolveExternalModFile(filePath, decl.modName, decl.pathAttr, decl.modStack);
      if (modFile !== undefined && isInsideWorkspace(modFile, workspaceRoot)) {
        externalModGuardByFile.set(modFile, mergeGuards(externalModGuardByFile.get(modFile), coveringGuard));
      }
    }
  }

  // Transitive propagation for nested external `mod bar;` (including `#[path]`
  // and inline `mod outer { mod child; }`) inside gated module files.
  const extQueue = [...externalModGuardByFile.keys()];
  const extVisited = new Set<string>(extQueue);
  while (extQueue.length > 0) {
    const modFile = extQueue.shift()!;
    const guard = externalModGuardByFile.get(modFile)!;
    const lines = readLinesFor(modFile);
    if (lines === undefined || lines.length === 0) {
      continue;
    }
    const text = fileTexts.get(modFile) ?? lines.join("\n");
    fileTexts.set(modFile, text);
    const localSpans = spansByFile.get(modFile);
    for (const decl of findRustExternalModDecls(text)) {
      let childGuard: ActiveGuard = decl.hasCfgTest ? { ...guard, isTest: true } : guard;
      if (localSpans !== undefined) {
        for (const span of localSpans) {
          if (span.attrTokensOnly !== true && decl.offset >= span.startOffset && decl.offset < span.endOffset) {
            childGuard = mergeGuards(childGuard, {
              featureExpr: span.featureExpr,
              features: span.features,
              definiteInactive: span.definiteInactive === true,
              ...(isRustCfgTestPredicate(span.featureExpr) ? { isTest: true } : {}),
            });
          }
        }
      }
      const child = resolveExternalModFile(modFile, decl.modName, decl.pathAttr, decl.modStack);
      if (child !== undefined && isInsideWorkspace(child, workspaceRoot)) {
        externalModGuardByFile.set(child, mergeGuards(externalModGuardByFile.get(child), childGuard));
        if (!extVisited.has(child)) {
          extVisited.add(child);
          extQueue.push(child);
        }
      }
    }
  }

  // Check if the target symbol's OWN declaration sits inside an inactive cfg span.
  let targetInactiveGuard: { featureExpr: string; features: string[] } | undefined;
  const targetExtGuard = externalModGuardByFile.get(targetFile);
  if (targetExtGuard !== undefined) {
    targetInactiveGuard = { featureExpr: targetExtGuard.featureExpr, features: targetExtGuard.features };
  }
  const targetFileSpans = spansByFile.get(targetFile);
  if (targetFileSpans !== undefined) {
    for (const span of targetFileSpans) {
      if (
        span.attrTokensOnly !== true &&
        options.targetDefLine0 >= span.startLine0 &&
        options.targetDefLine0 <= span.endLine0
      ) {
        const merged = mergeGuards(
          targetInactiveGuard !== undefined ? { ...targetInactiveGuard, definiteInactive: true } : undefined,
          {
            featureExpr: span.featureExpr,
            features: span.features,
            definiteInactive: span.definiteInactive === true,
          },
        );
        targetInactiveGuard = { featureExpr: merged.featureExpr, features: merged.features };
      }
    }
  }

  // Pass 2: match target symbol tokens inside every inactive span across the workspace.
  const rawBySite = new Map<
    string,
    {
      file: string;
      line0: number;
      guard: ActiveGuard;
      isTest: boolean;
      snippet: string;
    }
  >();

  for (const filePath of files) {
    const extGuard = externalModGuardByFile.get(filePath);
    const fileSpans = spansByFile.get(filePath);
    if (extGuard === undefined && (fileSpans === undefined || fileSpans.length === 0)) {
      continue;
    }
    const lines = readLinesFor(filePath);
    if (lines === undefined || lines.length === 0) {
      continue;
    }
    const text = fileTexts.get(filePath) ?? lines.join("\n");
    if (!text.includes(bareTarget)) {
      continue;
    }

    const effectiveSpans: RustInactiveCfgSpan[] =
      extGuard !== undefined
        ? [
            {
              startOffset: 0,
              endOffset: text.length,
              startLine0: 0,
              endLine0: lines.length - 1,
              featureExpr: extGuard.featureExpr,
              features: extGuard.features,
              definiteInactive: extGuard.definiteInactive,
              ...(extGuard.isTest === true ? { isTest: true } : {}),
            },
          ]
        : fileSpans!;

    for (const span of effectiveSpans) {
      const spanIsTest = span.isTest === true || isRustCfgTestPredicate(span.featureExpr);
      const matchedLines = findMatchingLinesInSpan(text, span, bareTarget, options.mode);
      for (const line0 of matchedLines) {
        if (filePath === targetFile && line0 === options.targetDefLine0) {
          continue;
        }
        const line1 = line0 + 1;
        const siteKey = `${filePath}\u0000${line1}`;
        if (options.activeSites.has(siteKey)) {
          continue;
        }
        const existing = rawBySite.get(siteKey);
        if (existing !== undefined) {
          existing.guard = mergeGuards(existing.guard, {
            featureExpr: span.featureExpr,
            features: span.features,
            definiteInactive: span.definiteInactive === true,
            ...(spanIsTest ? { isTest: true } : {}),
          });
          if (spanIsTest) {
            existing.isTest = true;
          }
          continue;
        }
        const snippet = (lines[line0] ?? "").trim();
        if (snippet.length === 0) {
          continue;
        }
        const isTest =
          spanIsTest ||
          isTestReferenceSite({
            languageId: "rust",
            filePath,
            workspaceRoot,
            inWorkspace: true,
            lines,
            line0,
            rustCfgTestCache,
          });
        rawBySite.set(siteKey, {
          file: filePath,
          line0,
          guard: {
            featureExpr: span.featureExpr,
            features: span.features,
            definiteInactive: span.definiteInactive === true,
            ...(isTest ? { isTest: true } : {}),
          },
          isTest,
          snippet,
        });
      }
    }
  }

  const allEntries = [...rawBySite.values()].sort(
    (a, b) => Number(a.isTest) - Number(b.isTest) || compareCodeUnit(a.file, b.file) || a.line0 - b.line0,
  );

  let filteredTestCount = 0;
  const filteredTestFeatureSet = new Set<string>();
  const kept = options.noTests
    ? allEntries.filter((entry) => {
        if (entry.isTest) {
          filteredTestCount += 1;
          for (const f of entry.guard.features) {
            filteredTestFeatureSet.add(f);
          }
          return false;
        }
        return true;
      })
    : allEntries;

  const maxWindowBytes =
    options.maxWindowBytes !== undefined && Number.isFinite(options.maxWindowBytes) && options.maxWindowBytes > 0
      ? options.maxWindowBytes
      : 0;
  const INACTIVE_HEADER_BYTES = 64;
  let usedBytes = maxWindowBytes > 0 ? INACTIVE_HEADER_BYTES : 0;
  let truncatedCount = 0;
  const truncatedFeatureSet = new Set<string>();

  const candidates: InactiveCfgCandidate[] = [];
  for (let idx = 0; idx < kept.length; idx++) {
    const entry = kept[idx];
    const baseCandidate: InactiveCfgCandidate = {
      file: entry.file,
      line: entry.line0 + 1,
      featureExpr: entry.guard.featureExpr,
      snippet: entry.snippet,
      isTest: entry.isTest,
    };

    if (options.includeWindows) {
      const lines = readLinesFor(entry.file);
      let chosenWindow: { startLine: number; endLine: number; text: string } | undefined;
      let chosenBytes = estimateInactiveCandidateBytes(baseCandidate, workspaceRoot);
      if (lines !== undefined && entry.line0 < lines.length) {
        const sliced = sliceCandidateWindow(lines, entry.line0, options.contextLines);
        const fullBytes = estimateInactiveCandidateBytes({ ...baseCandidate, window: sliced }, workspaceRoot);
        if (maxWindowBytes <= 0 || usedBytes + fullBytes <= maxWindowBytes) {
          chosenWindow = sliced;
          chosenBytes = fullBytes;
        } else {
          const single = sliceCandidateWindow(lines, entry.line0, 0);
          const singleBytes = estimateInactiveCandidateBytes({ ...baseCandidate, window: single }, workspaceRoot);
          if (usedBytes + singleBytes <= maxWindowBytes || candidates.length === 0) {
            chosenWindow = single;
            chosenBytes = singleBytes;
          } else {
            truncatedCount = kept.length - idx;
            for (let k = idx; k < kept.length; k++) {
              for (const f of kept[k].guard.features) {
                truncatedFeatureSet.add(f);
              }
            }
            break;
          }
        }
      } else if (maxWindowBytes > 0 && usedBytes + chosenBytes > maxWindowBytes && candidates.length > 0) {
        truncatedCount = kept.length - idx;
        for (let k = idx; k < kept.length; k++) {
          for (const f of kept[k].guard.features) {
            truncatedFeatureSet.add(f);
          }
        }
        break;
      }
      usedBytes += chosenBytes;
      candidates.push(chosenWindow !== undefined ? { ...baseCandidate, window: chosenWindow } : baseCandidate);
    } else {
      const bytes = estimateInactiveCandidateBytes(baseCandidate, workspaceRoot);
      if (maxWindowBytes > 0 && usedBytes + bytes > maxWindowBytes && candidates.length > 0) {
        truncatedCount = kept.length - idx;
        for (let k = idx; k < kept.length; k++) {
          for (const f of kept[k].guard.features) {
            truncatedFeatureSet.add(f);
          }
        }
        break;
      }
      usedBytes += bytes;
      candidates.push(baseCandidate);
    }
  }

  return {
    workspaceInactiveFeatures: cargo.inactiveFeatures,
    ...(targetInactiveGuard !== undefined ? { targetInactiveGuard } : {}),
    candidates,
    truncatedCount,
    truncatedFeatures: [...truncatedFeatureSet].sort(compareCodeUnit),
    filteredTestCount,
    filteredTestFeatures: [...filteredTestFeatureSet].sort(compareCodeUnit),
    skippedFiles,
  };
}

/** Return true when `(filePath, line0, char0)` lies inside a Rust span that is
 *  provably inactive (`definiteInactive: true`) under default Cargo features.
 *  Used by `refsCore` so syntactic LSP hits inside disabled `#[cfg(feature)]`
 *  bodies (such as Rust type alias references) are classified cleanly under
 *  `inactiveCfgCandidates` instead of pretending to be active compiled refs. */
export function isSiteInDefiniteInactiveRustCfg(params: {
  filePath: string;
  lines: readonly string[] | undefined;
  line0: number;
  char0: number;
  cargoFeatures: CargoOptionalFeatures;
  spanCache?: Map<string, RustInactiveCfgSpan[]>;
}): boolean {
  if (!hasAnyCargoFeatures(params.cargoFeatures) || params.lines === undefined || params.lines.length === 0) {
    return false;
  }
  const canon = canonicalRoot(params.filePath);
  let spans = params.spanCache?.get(canon);
  if (spans === undefined) {
    const { active, inactive } = featureSetsForFile(canon, params.cargoFeatures);
    spans = inactive.size > 0 || active.size > 0 ? findRustInactiveCfgSpans(params.lines, active, inactive) : [];
    params.spanCache?.set(canon, spans);
  }
  if (spans.length === 0) {
    return false;
  }
  let offset = 0;
  for (let l = 0; l < params.line0 && l < params.lines.length; l++) {
    offset += params.lines[l].length + 1;
  }
  offset += Math.max(0, params.char0);
  return spans.some(
    (span) =>
      span.definiteInactive === true &&
      span.attrTokensOnly !== true &&
      offset >= span.startOffset &&
      offset < span.endOffset,
  );
}

/** Extract sorted unique feature names mentioned in `feature = "..."` or
 *  `feature = r#"..."#` clauses of `candidates`, falling back to raw
 *  `featureExpr` if no feature literal exists. */
export function extractCandidateFeatureNames(candidates: readonly InactiveCfgCandidate[]): string[] {
  const names = new Set<string>();
  for (const c of candidates) {
    const expr = stripRustCommentsInExpr(c.featureExpr);
    let matched = false;
    let i = 0;
    while (i < expr.length) {
      const ch = expr[i];
      if (ch === '"') {
        i = skipRustString(expr, i);
        continue;
      }
      if (ch === "r" || ch === "b" || ch === "c") {
        const rawEnd = skipRustRawString(expr, i);
        if (rawEnd > i) {
          i = rawEnd;
          continue;
        }
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) {
          j += 1;
        }
        const word = expr.slice(i, j);
        if (word === "feature") {
          let k = j;
          while (k < expr.length && /\s/.test(expr[k])) {
            k += 1;
          }
          if (expr[k] === "=") {
            let v = k + 1;
            while (v < expr.length && /\s/.test(expr[v])) {
              v += 1;
            }
            let valEnd = -1;
            if (expr[v] === '"') {
              valEnd = skipRustString(expr, v);
            } else if (expr[v] === "r") {
              valEnd = skipRustRawString(expr, v);
            }
            if (valEnd > v) {
              const val = parseRustStringLiteralValue(expr.slice(v, valEnd));
              if (val !== undefined && val.length > 0) {
                names.add(val);
                matched = true;
              }
              i = valEnd;
              continue;
            }
          }
        }
        i = j;
        continue;
      }
      i += 1;
    }
    if (!matched && c.featureExpr.trim().length > 0) {
      names.add(c.featureExpr.trim());
    }
  }
  return [...names].sort(compareCodeUnit);
}

/** Build a concise `meta.warnings[]` entry whenever inactive `#[cfg(feature)]`
 *  candidates are surfaced (or were omitted by a tight budget while preserving
 *  an inactive-feature `unverifiedReason`). Preserves the full untruncated
 *  candidate count and feature set carried in `fallbackUnverifiedReason` when
 *  `candidates` was trimmed by `--budget` or `maxWindowBytes`. */
export function inactiveFeatureWarningsFor(
  candidates: readonly InactiveCfgCandidate[] | undefined,
  fallbackUnverifiedReason?: string,
): string[] {
  if (candidates !== undefined && candidates.length > 0) {
    const featureSet = new Set<string>(extractCandidateFeatureNames(candidates));
    let totalCount = candidates.length;
    if (fallbackUnverifiedReason !== undefined) {
      const countMatch = /(\d+)(?:\s+of\s+(\d+))?\s+inactive #\[cfg\(feature\)\] candidate\(s\)/.exec(
        fallbackUnverifiedReason,
      );
      if (countMatch !== null) {
        const parsedTotal = Number.parseInt(countMatch[2] ?? countMatch[1], 10);
        if (Number.isFinite(parsedTotal) && parsedTotal > totalCount) {
          totalCount = parsedTotal;
        }
      }
      const featMatch = /inactive #\[cfg\(feature\)\] candidate\(s\)(?:\s+\(truncated\))?:\s*([^;]+)/.exec(
        fallbackUnverifiedReason,
      );
      if (featMatch !== null) {
        for (const raw of featMatch[1].split(",")) {
          const name = raw.trim();
          if (name.length > 0) {
            featureSet.add(name);
          }
        }
      }
    }
    const features = [...featureSet].sort(compareCodeUnit);
    const featSuffix = features.length > 0 ? `: ${features.join(", ")}` : "";
    const shownSuffix = totalCount > candidates.length ? ` (${candidates.length} shown)` : "";
    return [
      `inactive #[cfg(feature)] warning: ${totalCount} candidate(s) found under inactive Cargo feature(s)${shownSuffix}${featSuffix}`,
    ];
  }
  if (fallbackUnverifiedReason !== undefined && fallbackUnverifiedReason.includes("inactive #[cfg(feature)]")) {
    return [`inactive #[cfg(feature)] warning: ${fallbackUnverifiedReason}`];
  }
  return [];
}

function displayRelPath(absPath: string, workspaceRoot: string): string {
  const realFile = canonicalRoot(absPath);
  const realRoot = canonicalRoot(workspaceRoot);
  if (isInsideWorkspace(realFile, realRoot)) {
    const rel = path.relative(realRoot, realFile);
    if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  return realFile;
}

/** Measure exact UTF-8 byte cost of rendering one `InactiveCfgCandidate`
 *  (summary row plus optional verbatim window) in text mode. */
export function estimateInactiveCandidateBytes(
  candidate: Pick<InactiveCfgCandidate, "file" | "line" | "featureExpr" | "snippet" | "window">,
  workspaceRoot: string,
): number {
  const rel = displayRelPath(candidate.file, workspaceRoot);
  let bytes = Buffer.byteLength(
    `  ${rel}:${candidate.line}  [${candidate.featureExpr}]  | ${candidate.snippet}\n`,
    "utf8",
  );
  if (candidate.window !== undefined) {
    bytes += Buffer.byteLength(
      `${rel}:${candidate.window.startLine}-${candidate.window.endLine}\n${candidate.window.text}\n`,
      "utf8",
    );
  }
  return bytes;
}

/** Render the `--- inactive #[cfg(feature)] candidates (<N>) ---` text block
 *  shared by `c80 callers`, `c80 refs`, and `c80 pack`. */
export function formatInactiveCfgCandidatesLines(
  candidates: readonly InactiveCfgCandidate[] | undefined,
  workspaceRoot: string,
): string[] {
  if (candidates === undefined || candidates.length === 0) {
    return [];
  }
  const out: string[] = [`--- inactive #[cfg(feature)] candidates (${candidates.length}) ---`];
  for (const c of candidates) {
    const rel = displayRelPath(c.file, workspaceRoot);
    out.push(`  ${rel}:${c.line}  [${c.featureExpr}]  | ${c.snippet}`);
    if (c.window !== undefined) {
      out.push(`${rel}:${c.window.startLine}-${c.window.endLine}`);
      out.push(c.window.text);
    }
  }
  return out;
}
