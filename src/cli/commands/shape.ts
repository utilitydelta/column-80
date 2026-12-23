/**
 * `c80 shape <TypeName>` — bounded cross-file type shape from the CLI.
 *
 * Addressing is name-first. `--file` anchors both the language and the project
 * root; `--lang` anchors the language at the current repo root; neither is an
 * `ambiguous-language` refusal in a polyglot repo rather than a guess.
 */
import * as fs from "fs";
import * as path from "path";
import { isIgnoredScanDir } from "../ignoreDirs";
import { canonicalRoot, repoRootFor, resolveCommandFilePath, validateExplicitRoot } from "../paths";
import { requestWithRetry } from "../daemonClient";
import { languagesAtRoot, projectRootForFile, projectRootForLanguage } from "../projectPool";
import { languageForFile, parseLanguageFlag, VALID_LANGUAGE_FLAG_LIST } from "../language";
import {
  ambiguousSummaryMaxBytes,
  formatCandidateSummary,
  type AmbiguousCandidate,
} from "../addressing";
import { isInsideWorkspace } from "../callersCore";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { DEFAULT_SHAPE_BATCH_BUDGET, SHAPE_SHELL_SAFE_BYTES, sliceUtf8Safe, type ShapeResult } from "../shapeCore";
import type { BatchShapeItem, BatchShapeResult, CliEnvelope, CliErrorCode, CliMeta } from "../protocol";
import { EXIT_OK, EXIT_REFUSAL } from "../protocol";
import { applyShapeDocs } from "./shapeDocs";

export interface ShapeOptions {
  typeName?: string;
  typeNames?: string[];
  file?: string;
  lang?: string;
  root?: string;
  budget: number;
  /** True when `--budget` was explicitly passed on the CLI; omitted/false on
   *  multi-type batches applies the shell-safe `DEFAULT_SHAPE_BATCH_BUDGET`. */
  budgetSpecified?: boolean;
  /** `--no-doc`: no doc summaries. By default they fill the budget left over. */
  noDoc?: boolean;
  /** How long to wait for cold indexing; 0 means `--no-wait`. */
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface ShapeOutcome {
  exitCode: number;
  envelope: CliEnvelope<ShapeResult | BatchShapeResult>;
  text: string;
}

export type DaemonBatchItem =
  | { typeName: string; status: "ok"; shape: ShapeResult; languageId?: string; projectRoot?: string }
  | {
      typeName: string;
      status: "ambiguous";
      candidates?: AmbiguousCandidate[];
      languageId?: string;
      projectRoot?: string;
    }
  | { typeName: string; status: "not-found"; message?: string; languageId?: string; projectRoot?: string }
  | {
      typeName: string;
      status: "error";
      message: string;
      errorCode?: string;
      languageId?: string;
      projectRoot?: string;
    };

function displayPath(absPath: string, workspaceRoot: string): string {
  if (!path.isAbsolute(absPath)) {
    return absPath;
  }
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

/** Format a single resolved `ShapeResult` in text mode with 1-based `:definedLine`. */
export function formatShapeText(shape: ShapeResult, workspaceRoot?: string): string {
  const shownFile =
    shape.definedIn !== undefined
      ? workspaceRoot !== undefined
        ? displayPath(shape.definedIn, workspaceRoot)
        : shape.definedIn
      : undefined;
  const location =
    shownFile !== undefined
      ? shape.definedLine !== undefined
        ? `${shownFile}:${shape.definedLine}`
        : shownFile
      : "?";
  return [
    `${shape.typeName} (${shape.languageId}) in ${location}`,
    ...(shape.importLine !== undefined ? [`import: ${shape.importLine}`] : []),
    shape.block.trimEnd(),
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

const DEFAULT_SHAPE_BATCH_BYTE_CEILING = SHAPE_SHELL_SAFE_BYTES;
const BATCH_SHAPE_TRUNC_MARKER = "// ... truncated by batch budget; split batch into fewer types";

function enforceDefaultBatchShapeByteCap(
  items: BatchShapeItem[],
  textSections: string[],
  workspaceRoot: string,
  byteCeiling: number,
): string {
  const initialJoined = textSections.join("\n---\n");
  if (Buffer.byteLength(initialJoined, "utf8") <= byteCeiling) {
    return initialJoined;
  }

  interface TrimState {
    baseLines: string[];
    keptCount: number;
    hasMarker: boolean;
  }
  const states = new Map<number, TrimState>();
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (item.ok && item.result !== undefined) {
      const baseLines = item.result.block.trimEnd().split("\n");
      states.set(idx, { baseLines, keptCount: baseLines.length, hasMarker: false });
    }
  }

  const origIndices = items.map((_, i) => i);

  const rebuildItem = (idx: number): void => {
    const st = states.get(origIndices[idx]);
    const item = items[idx];
    if (st === undefined || !item.ok || item.result === undefined) {
      return;
    }
    const lines = st.baseLines.slice(0, st.keptCount);
    if (st.hasMarker) {
      lines.push(BATCH_SHAPE_TRUNC_MARKER);
    }
    const updatedShape: ShapeResult = { ...item.result, block: lines.join("\n") };
    items[idx] = { ...item, result: updatedShape };
    textSections[idx] = formatShapeText(updatedShape, workspaceRoot);
  };

  const sectionBytes = textSections.map((s) => Buffer.byteLength(s, "utf8"));
  const sepBytes = Buffer.byteLength("\n---\n", "utf8");
  let totalBytes =
    sectionBytes.reduce((sum, n) => sum + n, 0) + Math.max(0, sectionBytes.length - 1) * sepBytes;

  const syncSectionBytes = (idx: number): void => {
    const nextLen = Buffer.byteLength(textSections[idx], "utf8");
    totalBytes += nextLen - sectionBytes[idx];
    sectionBytes[idx] = nextLen;
  };

  // Pass 1: Fairly water-fill trim the longest multi-line blocks at line boundaries.
  while (totalBytes > byteCeiling) {
    let bestIdx = -1;
    let bestBlockBytes = -1;
    for (const [idx, st] of states.entries()) {
      if (st.keptCount <= 1) {
        continue;
      }
      const blockBytes = Buffer.byteLength(items[idx].result!.block, "utf8");
      if (blockBytes > bestBlockBytes) {
        bestBlockBytes = blockBytes;
        bestIdx = idx;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const st = states.get(bestIdx)!;
    const prevBytes = sectionBytes[bestIdx];
    st.keptCount -= 1;
    st.hasMarker = true;
    rebuildItem(bestIdx);
    syncSectionBytes(bestIdx);
    // If adding the truncation marker made the section no shorter, drop extra
    // trailing lines until the section actually shrinks (or reaches 1 line).
    while (st.keptCount > 1 && sectionBytes[bestIdx] >= prevBytes) {
      st.keptCount -= 1;
      rebuildItem(bestIdx);
      syncSectionBytes(bestIdx);
    }
  }

  // Dedupe integrity pass: strip any `// <T> (shown above)` note whose referent
  // declaration was trimmed out of earlier items during Pass 1 water-fill.
  const SHOWN_ABOVE_LINE_RE = /^\/\/\s+(.+?)\s+\(shown above\)$/;
  const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const findDeclLine = (name: string, defText: string): string | undefined => {
    const nameRe = new RegExp(`\\b${escapeRegExp(name)}\\b`);
    for (const rawLine of defText.split("\n")) {
      const trimmed = rawLine.trim();
      if (
        trimmed.length === 0 ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("/*") ||
        trimmed.startsWith("*") ||
        trimmed.startsWith("#") ||
        trimmed.startsWith("@") ||
        trimmed.startsWith("[")
      ) {
        continue;
      }
      if (nameRe.test(trimmed)) {
        return trimmed;
      }
    }
    return undefined;
  };
  const shownDefs = new Set<string>();
  for (let idx = 0; idx < items.length; idx++) {
    const st = states.get(idx);
    const item = items[idx];
    if (st === undefined || !item.ok || item.result === undefined) {
      continue;
    }
    const keptLines = st.baseLines.slice(0, st.keptCount);
    const removedPlaceholders = new Set<string>();
    const filteredLines: string[] = [];
    for (const line of keptLines) {
      const m = SHOWN_ABOVE_LINE_RE.exec(line.trim());
      if (m !== null && !shownDefs.has(m[1])) {
        removedPlaceholders.add(m[1]);
        continue;
      }
      filteredLines.push(line);
    }
    if (removedPlaceholders.size > 0) {
      const collapsed: string[] = [];
      for (const line of filteredLines) {
        if (line.trim() === "") {
          if (collapsed.length === 0 || collapsed[collapsed.length - 1].trim() === "") {
            continue;
          }
          collapsed.push("");
        } else {
          collapsed.push(line);
        }
      }
      while (collapsed.length > 0 && collapsed[collapsed.length - 1].trim() === "") {
        collapsed.pop();
      }
      st.baseLines = collapsed;
      st.keptCount = collapsed.length;
      const nextDefs = item.result.defs.filter((d) => {
        const m = SHOWN_ABOVE_LINE_RE.exec(d.def.trim());
        return !(m !== null && (removedPlaceholders.has(d.name) || removedPlaceholders.has(m[1])));
      });
      const nextDropped = [...item.result.dropped];
      for (const name of removedPlaceholders) {
        if (!nextDropped.includes(name)) {
          nextDropped.push(name);
        }
      }
      items[idx] = {
        ...item,
        result: { ...item.result, defs: nextDefs, dropped: nextDropped },
      };
      rebuildItem(idx);
      syncSectionBytes(idx);
    }

    const curResult = items[idx].result!;
    const survivingLines = new Set(
      curResult.block
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0),
    );
    for (const d of curResult.defs) {
      if (SHOWN_ABOVE_LINE_RE.test(d.def.trim())) {
        continue;
      }
      const declLine = findDeclLine(d.name, d.def);
      if (declLine !== undefined && survivingLines.has(declLine)) {
        shownDefs.add(d.name);
      }
    }
  }

  // Pass 2: If even 1-line blocks + markers exceed the cap, drop markers first.
  while (totalBytes > byteCeiling) {
    let bestIdx = -1;
    let bestBytes = -1;
    for (const [idx, st] of states.entries()) {
      if (!st.hasMarker) {
        continue;
      }
      if (sectionBytes[idx] > bestBytes) {
        bestBytes = sectionBytes[idx];
        bestIdx = idx;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const st = states.get(bestIdx)!;
    st.hasMarker = false;
    rebuildItem(bestIdx);
    syncSectionBytes(bestIdx);
  }

  // Pass 2b: Before dropping sibling types, slice oversized 1-line blocks at
  // UTF-8 codepoint boundaries (keeping a readable floor so large batches still
  // drop excess trailing types cleanly in Pass 3).
  const MIN_SIBLING_LINE_BYTES = 160;
  while (totalBytes > byteCeiling) {
    let bestIdx = -1;
    let bestBlockBytes = MIN_SIBLING_LINE_BYTES;
    for (const [idx, st] of states.entries()) {
      if (st.keptCount !== 1) {
        continue;
      }
      const lineBytes = Buffer.byteLength(st.baseLines[0] ?? "", "utf8");
      if (lineBytes > bestBlockBytes) {
        bestBlockBytes = lineBytes;
        bestIdx = idx;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const st = states.get(bestIdx)!;
    const curLine = st.baseLines[0] ?? "";
    const excess = totalBytes - byteCeiling;
    const targetBytes = Math.max(MIN_SIBLING_LINE_BYTES, bestBlockBytes - excess);
    const sliced = sliceUtf8Safe(curLine, targetBytes, " ...");
    if (sliced === curLine || Buffer.byteLength(sliced, "utf8") >= bestBlockBytes) {
      break;
    }
    st.baseLines = [sliced];
    rebuildItem(bestIdx);
    syncSectionBytes(bestIdx);
  }

  // Pass 3: Extreme fallback when minimal 1-line blocks + headers still exceed
  // `byteCeiling`: omit failed items from the tail first before ever dropping
  // resolved types, preserving relative order of surviving items and exit 0.
  let omittedCount = 0;
  const formatFooter = (count: number): string =>
    count > 0
      ? `\n... (+${count} more ${count === 1 ? "type" : "types"} omitted by batch budget; truncated, split batch into fewer types)`
      : "";
  while (items.length > 1) {
    const footerBytes = Buffer.byteLength(formatFooter(omittedCount), "utf8");
    if (totalBytes + footerBytes <= byteCeiling) {
      break;
    }
    let removeIdx = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      if (!items[i].ok) {
        removeIdx = i;
        break;
      }
    }
    if (removeIdx < 0) {
      removeIdx = items.length - 1;
    }
    const [removedBytes = 0] = sectionBytes.splice(removeIdx, 1);
    items.splice(removeIdx, 1);
    textSections.splice(removeIdx, 1);
    origIndices.splice(removeIdx, 1);
    totalBytes -= removedBytes + sepBytes;
    omittedCount += 1;
  }

  // Pass 4: Final UTF-8 single-line slice when even a single remaining 1-line
  // item (+ optional footer) still exceeds `byteCeiling` (covering both resolved
  // items and oversized failed items such as ambiguous/error messages).
  const finalFooterBytes = Buffer.byteLength(formatFooter(omittedCount), "utf8");
  if (totalBytes + finalFooterBytes > byteCeiling && items.length === 1) {
    const st = states.get(origIndices[0]);
    if (st !== undefined && st.keptCount === 1) {
      const curLine = st.baseLines[0] ?? "";
      const curLineBytes = Buffer.byteLength(curLine, "utf8");
      const excess = totalBytes + finalFooterBytes - byteCeiling;
      const targetBytes = Math.max(16, curLineBytes - excess);
      const sliced = sliceUtf8Safe(curLine, targetBytes, " ...");
      if (sliced !== curLine && Buffer.byteLength(sliced, "utf8") < curLineBytes) {
        st.baseLines = [sliced];
        rebuildItem(0);
        syncSectionBytes(0);
      }
    } else if (st === undefined) {
      const availBytes = Math.max(0, byteCeiling - finalFooterBytes);
      const sliced = sliceUtf8Safe(textSections[0] ?? "", availBytes, " ...");
      if (sliced !== textSections[0]) {
        textSections[0] = sliced;
        syncSectionBytes(0);
      }
    }
  }

  return `${textSections.join("\n---\n")}${formatFooter(omittedCount)}`;
}

function docSpareBytes(budget: number, text: string): number {
  return budget === 0 ? Infinity : Math.max(0, budget * 4 - Buffer.byteLength(text, "utf8"));
}

/** Assemble the batch CLI envelope, text sections (`\n---\n`), and exit code
 *  (`0` when at least one symbol resolved, `2` when all failed). */
export function buildBatchShapeOutcome(params: {
  rawItems: readonly DaemonBatchItem[];
  languageId?: string;
  projectRoot?: string;
  workspaceRoot: string;
  started: number;
  processStartMs?: number;
  warnings?: string[];
  budgetSpecified?: boolean;
  budget?: number;
}): ShapeOutcome {
  const { rawItems, languageId, projectRoot, workspaceRoot, started, processStartMs, warnings, budgetSpecified, budget } =
    params;
  const items: BatchShapeItem[] = [];
  const textSections: string[] = [];
  const byteCeiling =
    rawItems.length > 1 && budgetSpecified === false
      ? DEFAULT_SHAPE_BATCH_BYTE_CEILING
      : rawItems.length > 1 && budget !== undefined && budget > 0
        ? budget * 4
        : undefined;
  let okCount = 0;
  let ambiguousCount = 0;
  let overheadBytes = Math.max(0, rawItems.length - 1) * 5 + 1;
  for (const raw of rawItems) {
    const itemLang = raw.languageId ?? languageId;
    const itemRoot = raw.projectRoot ?? projectRoot;
    if (raw.status === "ok") {
      okCount += 1;
    } else if (raw.status === "ambiguous") {
      ambiguousCount += 1;
      const langPrefix = itemLang !== undefined ? `${itemLang} ` : "";
      const prefix = `${raw.typeName}: ambiguous-symbol: multiple ${langPrefix}declarations named ${raw.typeName} found ()`;
      overheadBytes += Buffer.byteLength(prefix, "utf8");
    } else if (raw.status === "error") {
      const missing = isToolchainMissingError(undefined, raw.message, raw.errorCode);
      const code: CliErrorCode = missing ? "toolchain-missing" : "daemon-error";
      overheadBytes += Buffer.byteLength(`${raw.typeName}: ${code}: ${raw.message}`, "utf8");
    } else {
      const message =
        raw.message ??
        (itemLang !== undefined && itemRoot !== undefined
          ? `no ${itemLang} type named ${raw.typeName} resolved from ${itemRoot}`
          : itemLang !== undefined
            ? `no ${itemLang} type named ${raw.typeName} resolved`
            : `no type named ${raw.typeName} resolved`);
      overheadBytes += Buffer.byteLength(`${raw.typeName}: not-found: ${message}`, "utf8");
    }
  }
  const perItemAmbiguousMaxBytes =
    ambiguousCount > 0 && byteCeiling !== undefined
      ? ambiguousSummaryMaxBytes(budgetSpecified === true ? budget : undefined, ambiguousCount, {
          okCount,
          totalItems: rawItems.length,
          overheadBytes,
          maxTotalBytes: byteCeiling,
        })
      : undefined;

  const distinctLanguages = new Set<string>();
  const distinctProjectRoots = new Set<string>();
  let anyMissingProjectRoot = false;
  for (const raw of rawItems) {
    const itemLang = raw.languageId ?? languageId;
    const itemRoot = raw.projectRoot ?? projectRoot;
    if (itemLang !== undefined) {
      distinctLanguages.add(itemLang);
    }
    if (itemRoot !== undefined) {
      distinctProjectRoots.add(itemRoot);
    } else {
      anyMissingProjectRoot = true;
    }
    if (raw.status === "ok") {
      items.push({ typeName: raw.typeName, ok: true, result: raw.shape });
      textSections.push(formatShapeText(raw.shape, workspaceRoot));
    } else if (raw.status === "ambiguous") {
      const candidates = Array.isArray(raw.candidates) ? raw.candidates : [];
      const summary = formatCandidateSummary(candidates, perItemAmbiguousMaxBytes);
      const langPrefix = itemLang !== undefined ? `${itemLang} ` : "";
      const message = `multiple ${langPrefix}declarations named ${raw.typeName} found${summary ? ` (${summary})` : ""}`;
      items.push({
        typeName: raw.typeName,
        ok: false,
        error: {
          code: "ambiguous-symbol",
          message,
          details: {
            ...(itemLang !== undefined ? { languageId: itemLang } : {}),
            ...(itemRoot !== undefined ? { projectRoot: itemRoot } : {}),
            typeName: raw.typeName,
            candidates,
          },
        },
      });
      textSections.push(`${raw.typeName}: ambiguous-symbol: ${message}`);
    } else if (raw.status === "error") {
      const missing = isToolchainMissingError(undefined, raw.message, raw.errorCode);
      const code: CliErrorCode = missing ? "toolchain-missing" : "daemon-error";
      items.push({
        typeName: raw.typeName,
        ok: false,
        error: { code, message: raw.message },
      });
      textSections.push(`${raw.typeName}: ${code}: ${raw.message}`);
    } else {
      const message =
        raw.message ??
        (itemLang !== undefined && itemRoot !== undefined
          ? `no ${itemLang} type named ${raw.typeName} resolved from ${itemRoot}`
          : itemLang !== undefined
            ? `no ${itemLang} type named ${raw.typeName} resolved`
            : `no type named ${raw.typeName} resolved`);
      items.push({
        typeName: raw.typeName,
        ok: false,
        error: { code: "not-found", message },
      });
      textSections.push(`${raw.typeName}: not-found: ${message}`);
    }
  }

  const cappedText =
    byteCeiling !== undefined
      ? enforceDefaultBatchShapeByteCap(items, textSections, workspaceRoot, byteCeiling)
      : textSections.join("\n---\n");

  let joinedText = cappedText;
  let from = 0;
  applyShapeDocs(items.map((item) => item.result), docSpareBytes(budget ?? 0, cappedText)).forEach((shape, i) => {
    const before = items[i].result?.block.trimEnd();
    if (shape === undefined || before === undefined) {
      return;
    }
    const at = joinedText.indexOf(before, from);
    if (at >= 0) {
      const block = shape.block.trimEnd();
      joinedText = joinedText.slice(0, at) + block + joinedText.slice(at + before.length);
      from = at + block.length;
    }
    items[i] = { ...items[i], result: shape };
  });

  const anyOk = items.some((item) => item.ok);
  const batchResult: BatchShapeResult = { batch: true, results: items };
  const metaLanguageId =
    distinctLanguages.size === 1
      ? [...distinctLanguages][0]
      : distinctLanguages.size === 0
        ? languageId
        : undefined;
  const metaProjectRoot =
    rawItems.length === 0
      ? projectRoot
      : distinctLanguages.size <= 1 && !anyMissingProjectRoot && distinctProjectRoots.size === 1
        ? [...distinctProjectRoots][0]
        : undefined;
  const meta: CliMeta = {
    workspaceRoot,
    ...(metaProjectRoot !== undefined ? { projectRoot: metaProjectRoot } : {}),
    ...(metaLanguageId !== undefined ? { languageId: metaLanguageId } : {}),
    ...(processStartMs !== undefined ? { coldStartMs: Math.max(0, started - processStartMs) } : {}),
    queryMs: Date.now() - started,
    warnings: warnings ?? [],
  };

  if (anyOk) {
    return {
      exitCode: EXIT_OK,
      text: joinedText,
      envelope: {
        ok: true,
        command: "shape",
        result: batchResult,
        meta,
      },
    };
  }

  const firstCode: CliErrorCode = items[0]?.error?.code ?? "not-found";
  return {
    exitCode: EXIT_REFUSAL,
    text: joinedText,
    envelope: {
      ok: false,
      command: "shape",
      result: batchResult,
      error: {
        code: firstCode,
        message: `all ${items.length} shape queries failed`,
        details: batchResult,
      },
      meta,
    },
  };
}

function failure(
  workspaceRoot: string,
  started: number,
  processStartMs: number | undefined,
  code:
    | "usage"
    | "unsupported-language"
    | "ambiguous-language"
    | "ambiguous-symbol"
    | "not-found"
    | "warming"
    | "daemon-error"
    | "toolchain-missing",
  message: string,
  details?: unknown,
  warnings?: string[],
): ShapeOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: `${code}: ${message}`,
    envelope: {
      ok: false,
      command: "shape",
      error: { code, message, ...(details !== undefined ? { details } : {}) },
      meta: {
        workspaceRoot,
        ...(processStartMs !== undefined ? { coldStartMs: Math.max(0, started - processStartMs) } : {}),
        queryMs: Date.now() - started,
        warnings: warnings ?? [],
      },
    },
  };
}

const SHAPE_LANGUAGES = new Set([
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
]);

function projectKind(languageId: string): string {
  switch (languageId) {
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return "typescript";
    default:
      return languageId;
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

/** Narrow candidate roots to those most specific to `cwdRoot`:
 *  1. manifests at or below `cwdRoot` take precedence over ancestor manifests
 *     (e.g. a TS package inside a polyglot repo whose root has `Cargo.toml`);
 *  2. otherwise keep the nearest enclosing ancestor(s) (longest path prefix). */
function narrowToCwd(
  entries: Array<{ projectRoot: string; languageId: string }>,
  cwdRoot: string,
): Array<{ projectRoot: string; languageId: string }> {
  const local = entries.filter((entry) => isSameOrInside(entry.projectRoot, cwdRoot));
  if (local.length > 0) {
    return local;
  }
  const enclosing = entries.filter((entry) => isSameOrInside(cwdRoot, entry.projectRoot));
  if (enclosing.length === 0) {
    return entries;
  }
  const deepest = Math.max(...enclosing.map((entry) => entry.projectRoot.length));
  return enclosing.filter((entry) => entry.projectRoot.length === deepest);
}

function languagesAgree(fileLang: string, explicitLang: string): boolean {
  if (fileLang === explicitLang) {
    return true;
  }
  return (
    (explicitLang === "typescript" && fileLang === "typescriptreact") ||
    (explicitLang === "javascript" && fileLang === "javascriptreact")
  );
}

function resolveShapeFilePath(rawFile: string, cwd: string, explicitRoot?: string): string {
  return resolveCommandFilePath(rawFile, cwd, explicitRoot);
}

export interface ParsedShapeTarget {
  /** Raw positional argument as passed by the user. */
  raw: string;
  /** Inline file path when `<file>::<Type>` had a recognized code extension. */
  filePath?: string;
  /** Type name to resolve. */
  typeName: string;
  /** True when `<file>::` had a recognized code extension but an empty type name. */
  invalidEmptyType?: boolean;
}

/** Parse a `c80 shape` positional argument into optional inline `<file>` and
 *  `<TypeName>`, triggering ONLY when the prefix before the first `::` carries
 *  a recognized code file extension (preserving Go `pkg.Type` and Rust
 *  `mod::Type` non-file paths intact). */
export function parseShapeTargetSpec(raw: string): ParsedShapeTarget {
  const sep = raw.indexOf("::");
  if (sep <= 0) {
    return { raw, typeName: raw };
  }
  const lhs = raw.slice(0, sep);
  const rhs = raw.slice(sep + 2);
  if (languageForFile(lhs) === undefined) {
    return { raw, typeName: raw };
  }
  const trimmedType = rhs.trim();
  if (trimmedType.length === 0) {
    return { raw, filePath: lhs, typeName: "", invalidEmptyType: true };
  }
  return { raw, filePath: lhs, typeName: trimmedType };
}

function detectDirectoryShapeLanguages(dirPath: string): string[] {
  const found = new Set<string>();
  const stack: string[] = [dirPath];
  const visited = new Set<string>();
  const MAX_VISITED_DIRS = 500;
  let visitedDirs = 0;

  while (stack.length > 0 && visitedDirs < MAX_VISITED_DIRS) {
    const cur = stack.pop()!;
    const real = canonicalRoot(cur);
    if (visited.has(real)) {
      continue;
    }
    visited.add(real);
    visitedDirs += 1;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (isIgnoredScanDir(ent.name, { skipHidden: true })) {
        continue;
      }
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) {
        continue;
      }
      if (/\.d\.[cm]?ts$/i.test(ent.name) || ent.name.endsWith(".pb.go") || ent.name.endsWith(".g.cs")) {
        continue;
      }
      const lang = languageForFile(full);
      if (lang !== undefined && SHAPE_LANGUAGES.has(lang)) {
        found.add(projectKind(lang));
        if (found.size >= 2) {
          return [...found].sort();
        }
      }
    }
  }
  return [...found].sort();
}

export async function runShape(opts: ShapeOptions): Promise<ShapeOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  const fallbackExplicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  const rawTypeNames =
    opts.typeNames !== undefined
      ? opts.typeNames
      : opts.typeName !== undefined
        ? [opts.typeName]
        : [];
  const parsedTargets = rawTypeNames.map((n) => (typeof n === "string" ? parseShapeTargetSpec(n) : { raw: "", typeName: "" }));
  const firstInlineFilePath = parsedTargets.find((p) => p.filePath !== undefined)?.filePath;
  const initialAnchorPath = opts.file ?? firstInlineFilePath;
  const initialWorkspaceRoot =
    fallbackExplicitRoot ??
    repoRootFor(initialAnchorPath !== undefined ? resolveShapeFilePath(initialAnchorPath, cwdRoot, undefined) : cwdRoot, cwdRoot);

  if (rawTypeNames.length === 0) {
    return failure(initialWorkspaceRoot, started, opts.processStartMs, "usage", "shape needs a type name");
  }
  if (
    rawTypeNames.some((n) => typeof n !== "string" || n.trim().length === 0) ||
    parsedTargets.some((p) => p.invalidEmptyType === true)
  ) {
    return failure(initialWorkspaceRoot, started, opts.processStartMs, "usage", "shape type name must not be empty");
  }
  if (!Number.isInteger(opts.budget) || opts.budget < 0) {
    return failure(initialWorkspaceRoot, started, opts.processStartMs, "usage", "--budget must be a non-negative integer");
  }

  let normalizedLang: string | undefined;
  if (opts.lang !== undefined) {
    normalizedLang = parseLanguageFlag(opts.lang);
    if (normalizedLang === undefined) {
      return failure(
        initialWorkspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `invalid --lang '${opts.lang}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
      );
    }
  }

  let explicitRoot = fallbackExplicitRoot;
  if (opts.root !== undefined) {
    const rootCheck = validateExplicitRoot(opts.root);
    if (!rootCheck.ok) {
      return failure(initialWorkspaceRoot, started, opts.processStartMs, "not-found", rootCheck.message);
    }
    explicitRoot = rootCheck.canonical;
  }
  const anchorRoot = explicitRoot ?? cwdRoot;
  const resolvedFile = opts.file !== undefined ? resolveShapeFilePath(opts.file, cwdRoot, explicitRoot) : undefined;
  const firstResolvedInline =
    firstInlineFilePath !== undefined ? resolveShapeFilePath(firstInlineFilePath, cwdRoot, explicitRoot) : undefined;
  // Daemon keying uses the explicit `--root` when provided or the enclosing
  // repo root (so nested packages share one c80d), while project discovery
  // stays anchored at `anchorRoot` first so a package subdirectory resolves
  // its own manifest instead of a sibling.
  const workspaceRoot = explicitRoot ?? repoRootFor(resolvedFile ?? firstResolvedInline ?? cwdRoot, cwdRoot);

  // Refuse explicit `--file` whenever it conflicts with any inline `<file>::<Type>` path.
  if (resolvedFile !== undefined) {
    const canonExplicitFile = canonicalRoot(resolvedFile);
    let explicitIsDir = false;
    try {
      explicitIsDir = fs.statSync(canonExplicitFile).isDirectory();
    } catch {
      explicitIsDir = false;
    }
    for (const parsed of parsedTargets) {
      if (parsed.filePath === undefined) {
        continue;
      }
      const canonInline = canonicalRoot(resolveShapeFilePath(parsed.filePath, cwdRoot, explicitRoot));
      if (explicitIsDir || canonInline !== canonExplicitFile) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "usage",
          `inline file '${parsed.filePath}' conflicts with explicit --file '${opts.file}'; pass one or the other`,
          { inlineFile: canonInline, file: canonExplicitFile },
        );
      }
    }
  }

  const hasInlineFileTargets = parsedTargets.some((p) => p.filePath !== undefined);

  // Multi-target batch with inline `<file>::<Type>` targets: resolve per-item
  // `targetFile`, isolate missing files, and group by `(languageId, projectRoot)`.
  if (hasInlineFileTargets && parsedTargets.length > 1) {
    const budgetSpecified = opts.budgetSpecified !== false;
    const effectiveBatchBudget = budgetSpecified ? opts.budget : DEFAULT_SHAPE_BATCH_BUDGET;

    interface ResolvedInlineSlot {
      index: number;
      typeName: string;
      languageId: string;
      projectRoot: string;
      targetFile?: string;
    }

    const rawItems = new Array<DaemonBatchItem>(parsedTargets.length);
    const resolvedSlots: ResolvedInlineSlot[] = [];

    // Pre-check explicit `--lang` conflicts on inline items up front as usage errors.
    for (const parsed of parsedTargets) {
      if (parsed.filePath !== undefined && normalizedLang !== undefined) {
        const inlineAbs = resolveShapeFilePath(parsed.filePath, cwdRoot, explicitRoot);
        const inferred = languageForFile(inlineAbs);
        if (inferred !== undefined && !languagesAgree(inferred, normalizedLang)) {
          return failure(
            workspaceRoot,
            started,
            opts.processStartMs,
            "usage",
            `inline file '${parsed.filePath}' (${inferred}) conflicts with --lang ${normalizedLang}; pass one or ensure they agree`,
            { file: inlineAbs, fileLanguageId: inferred, lang: normalizedLang },
          );
        }
      }
    }

    // Resolve explicit `--file` (when matching inline targets) or fallback
    // language/projectRoot for bare targets mixed alongside inline targets.
    const explicitFileExists = resolvedFile !== undefined && fs.existsSync(resolvedFile);
    const explicitFileLang = explicitFileExists ? languageForFile(resolvedFile) : undefined;
    const explicitFileRoot =
      explicitFileExists && explicitFileLang !== undefined && SHAPE_LANGUAGES.has(explicitFileLang)
        ? canonicalRoot(
            projectRootForFile(resolvedFile, explicitFileLang) ??
              (isSameOrInside(resolvedFile, workspaceRoot) ? workspaceRoot : path.dirname(resolvedFile)),
          )
        : undefined;
    const explicitFileCanon = resolvedFile !== undefined ? canonicalRoot(resolvedFile) : undefined;

    let fallbackLang = normalizedLang;
    let fallbackProjectRoot: string | undefined;
    if (resolvedFile === undefined && parsedTargets.some((p) => p.filePath === undefined)) {
      const firstExistingInline = parsedTargets.find(
        (p) => p.filePath !== undefined && fs.existsSync(resolveShapeFilePath(p.filePath, cwdRoot, explicitRoot)),
      );
      const firstInline = firstExistingInline ?? parsedTargets.find((p) => p.filePath !== undefined);
      if (fallbackLang === undefined && firstInline?.filePath !== undefined) {
        fallbackLang = languageForFile(resolveShapeFilePath(firstInline.filePath, cwdRoot, explicitRoot));
      }
      if (fallbackLang !== undefined) {
        const wanted = projectKind(fallbackLang);
        fallbackProjectRoot =
          projectRootForLanguage(anchorRoot, fallbackLang) ??
          languagesAtRoot(anchorRoot).find((e) => e.languageId === wanted)?.projectRoot ??
          languagesAtRoot(workspaceRoot).find((e) => e.languageId === wanted)?.projectRoot ??
          projectRootForLanguage(workspaceRoot, fallbackLang);
      }
    }

    for (let i = 0; i < parsedTargets.length; i++) {
      const parsed = parsedTargets[i];
      if (parsed.filePath !== undefined) {
        const inlineAbs = resolveShapeFilePath(parsed.filePath, cwdRoot, explicitRoot);
        if (!fs.existsSync(inlineAbs)) {
          const inlineLang = languageForFile(inlineAbs);
          rawItems[i] = {
            typeName: parsed.typeName,
            status: "not-found",
            message: `file not found: ${parsed.filePath}`,
            ...(inlineLang !== undefined ? { languageId: inlineLang } : {}),
          };
          continue;
        }
        const itemLang = languageForFile(inlineAbs);
        if (itemLang === undefined || !SHAPE_LANGUAGES.has(itemLang)) {
          rawItems[i] = {
            typeName: parsed.typeName,
            status: "error",
            errorCode: "unsupported-language",
            message: `no shape extractor handles ${path.extname(inlineAbs) || "this file type"}`,
          };
          continue;
        }
        const itemRoot = canonicalRoot(
          projectRootForFile(inlineAbs, itemLang) ??
            (isSameOrInside(inlineAbs, workspaceRoot) ? workspaceRoot : path.dirname(inlineAbs)),
        );
        resolvedSlots.push({
          index: i,
          typeName: parsed.typeName,
          languageId: itemLang,
          projectRoot: itemRoot,
          targetFile: canonicalRoot(inlineAbs),
        });
      } else if (resolvedFile !== undefined) {
        if (!explicitFileExists) {
          const fileLang = languageForFile(resolvedFile);
          rawItems[i] = {
            typeName: parsed.typeName,
            status: "not-found",
            message: `file not found: ${opts.file}`,
            ...(fileLang !== undefined ? { languageId: fileLang } : {}),
          };
          continue;
        }
        if (explicitFileLang === undefined || !SHAPE_LANGUAGES.has(explicitFileLang) || explicitFileRoot === undefined) {
          rawItems[i] = {
            typeName: parsed.typeName,
            status: "error",
            errorCode: "unsupported-language",
            message: `no shape extractor handles ${path.extname(resolvedFile) || "this file type"}`,
          };
          continue;
        }
        resolvedSlots.push({
          index: i,
          typeName: parsed.typeName,
          languageId: explicitFileLang,
          projectRoot: explicitFileRoot,
          targetFile: explicitFileCanon,
        });
      } else {
        if (fallbackLang === undefined || fallbackProjectRoot === undefined) {
          rawItems[i] = {
            typeName: parsed.typeName,
            status: "not-found",
            ...(fallbackLang !== undefined ? { languageId: fallbackLang } : {}),
            message:
              fallbackLang !== undefined
                ? `no ${fallbackLang} project manifest found for ${parsed.typeName} from ${anchorRoot}`
                : `no language project detected at or below ${anchorRoot}`,
          };
          continue;
        }
        resolvedSlots.push({
          index: i,
          typeName: parsed.typeName,
          languageId: fallbackLang,
          projectRoot: canonicalRoot(fallbackProjectRoot),
        });
      }
    }

    const groups = new Map<string, ResolvedInlineSlot[]>();
    for (const slot of resolvedSlots) {
      const key = `${slot.languageId}\u0000${slot.projectRoot}`;
      let list = groups.get(key);
      if (list === undefined) {
        list = [];
        groups.set(key, list);
      }
      list.push(slot);
    }

    const allWarnings: string[] = [];
    try {
      for (const group of groups.values()) {
        const grpLang = group[0].languageId;
        const grpRoot = group[0].projectRoot;
        const batchReply = (await requestWithRetry(
          workspaceRoot,
          "shapeBatch",
          {
            projectRoot: grpRoot,
            workspaceRoot,
            languageId: grpLang,
            typeNames: group.map((s) => s.typeName),
            targetFiles: group.map((s) => s.targetFile ?? null),
            budget: effectiveBatchBudget,
            budgetSpecified,
            waitReadyMs: opts.waitReadyMs,
            noWait: opts.noWait,
            ...(opts.noDoc === true ? {} : { docs: true }),
          },
          opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
        )) as { warming: true } | { items: DaemonBatchItem[] };
        if ("warming" in batchReply) {
          return failure(
            workspaceRoot,
            started,
            opts.processStartMs,
            "warming",
            `the ${grpLang} extractor is still warming; retry, or allow --wait-ready`,
            { languageId: grpLang, projectRoot: grpRoot },
          );
        }
        for (const w of csharpWarningsFor(grpLang, grpRoot, group[0].targetFile)) {
          if (!allWarnings.includes(w)) {
            allWarnings.push(w);
          }
        }
        for (let k = 0; k < group.length; k++) {
          const item = batchReply.items[k] ?? { typeName: group[k].typeName, status: "not-found" as const };
          rawItems[group[k].index] = {
            ...item,
            languageId: grpLang,
            projectRoot: grpRoot,
          };
        }
      }
      return buildBatchShapeOutcome({
        rawItems,
        languageId: normalizedLang,
        projectRoot: undefined,
        workspaceRoot,
        started,
        processStartMs: opts.processStartMs,
        warnings: allWarnings,
        budgetSpecified,
        budget: effectiveBatchBudget,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const missing = isToolchainMissingError(err, message);
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        missing ? "toolchain-missing" : "daemon-error",
        message,
      );
    }
  }

  const typeNames = parsedTargets.map((p) => p.typeName);
  const singleInlineFilePath = parsedTargets.length === 1 ? parsedTargets[0].filePath : undefined;
  const effectiveFileRaw = opts.file ?? singleInlineFilePath;
  const effectiveResolvedFile =
    effectiveFileRaw !== undefined ? resolveShapeFilePath(effectiveFileRaw, cwdRoot, explicitRoot) : undefined;

  let languageId: string | undefined;
  let projectRoot: string | undefined;
  let targetFile: string | undefined;

  if (effectiveFileRaw !== undefined && effectiveResolvedFile !== undefined) {
    targetFile = effectiveResolvedFile;
    let targetStat: fs.Stats | undefined;
    try {
      targetStat = fs.statSync(targetFile);
    } catch {
      targetStat = undefined;
    }

    if (targetStat !== undefined && targetStat.isDirectory()) {
      const canonDir = canonicalRoot(targetFile);
      targetFile = canonDir;
      if (normalizedLang !== undefined) {
        if (!SHAPE_LANGUAGES.has(normalizedLang)) {
          return failure(
            workspaceRoot,
            started,
            opts.processStartMs,
            "unsupported-language",
            `no shape pipeline for ${normalizedLang}`,
          );
        }
        languageId = normalizedLang;
      } else {
        const dirLangs = detectDirectoryShapeLanguages(canonDir);
        if (dirLangs.length === 0) {
          return failure(
            workspaceRoot,
            started,
            opts.processStartMs,
            "not-found",
            `no supported source files found in ${effectiveFileRaw}; pass --lang <id>`,
          );
        }
        if (dirLangs.length > 1) {
          return failure(
            workspaceRoot,
            started,
            opts.processStartMs,
            "ambiguous-language",
            `multiple languages detected in ${effectiveFileRaw} (${dirLangs.join(", ")}); pass --lang <id>`,
            { candidates: dirLangs, dir: canonDir },
          );
        }
        languageId = dirLangs[0];
      }
      const wanted = projectKind(languageId);
      const dirNearest = projectRootForLanguage(canonDir, languageId);
      const dirEntries = languagesAtRoot(canonDir).filter((entry) => entry.languageId === wanted);
      const localNearest = projectRootForLanguage(anchorRoot, languageId);
      const localEntries = languagesAtRoot(anchorRoot).filter((entry) => entry.languageId === wanted);
      const repoEntries = languagesAtRoot(workspaceRoot).filter((entry) => entry.languageId === wanted);
      projectRoot =
        dirNearest ??
        dirEntries[0]?.projectRoot ??
        localNearest ??
        localEntries[0]?.projectRoot ??
        repoEntries[0]?.projectRoot ??
        projectRootForLanguage(workspaceRoot, languageId) ??
        (isSameOrInside(canonDir, workspaceRoot) ? workspaceRoot : canonDir);
    } else {
      const inferred = languageForFile(targetFile);
      if (normalizedLang !== undefined && inferred !== undefined && !languagesAgree(inferred, normalizedLang)) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "usage",
          `--file (${inferred}) conflicts with --lang ${normalizedLang}; pass one or ensure they agree`,
          { file: targetFile, fileLanguageId: inferred, lang: normalizedLang },
        );
      }
      if (targetStat === undefined) {
        return failure(workspaceRoot, started, opts.processStartMs, "not-found", `file not found: ${effectiveFileRaw}`);
      }
      languageId = inferred;
      if (languageId === undefined) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "unsupported-language",
          `no shape extractor handles ${path.extname(targetFile) || "this file type"}`,
        );
      }
      projectRoot =
        projectRootForFile(targetFile, languageId) ??
        (isSameOrInside(targetFile, workspaceRoot) ? workspaceRoot : path.dirname(targetFile));
    }
  } else if (normalizedLang !== undefined) {
    if (!SHAPE_LANGUAGES.has(normalizedLang)) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no shape pipeline for ${normalizedLang}`,
      );
    }
    languageId = normalizedLang;
    const wanted = projectKind(normalizedLang);
    const localNearest = projectRootForLanguage(anchorRoot, normalizedLang);
    const localEntries = languagesAtRoot(anchorRoot).filter((entry) => entry.languageId === wanted);
    const repoEntries = languagesAtRoot(workspaceRoot).filter((entry) => entry.languageId === wanted);
    projectRoot =
      localNearest ??
      localEntries[0]?.projectRoot ??
      repoEntries[0]?.projectRoot ??
      projectRootForLanguage(workspaceRoot, normalizedLang);
    if (projectRoot === undefined) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no ${normalizedLang} project manifest at or above ${anchorRoot}`,
      );
    }
  } else {
    const cwdEntries = narrowToCwd(languagesAtRoot(anchorRoot), anchorRoot);
    const entries = cwdEntries.length > 0 ? cwdEntries : languagesAtRoot(workspaceRoot);
    const langs = [...new Set(entries.map((entry) => entry.languageId))];
    if (langs.length > 1) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "ambiguous-language",
        `multiple language roots detected (${langs.join(", ")}); pass --file <path> or --lang <id>`,
        { candidates: langs, roots: entries },
      );
    }
    if (entries.length === 0) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no language project detected at or below ${anchorRoot}`,
      );
    }
    languageId = entries[0].languageId;
    projectRoot = entries[0].projectRoot;
  }

  const root = canonicalRoot(projectRoot);
  if (!SHAPE_LANGUAGES.has(languageId)) {
    return failure(
      workspaceRoot,
      started,
      opts.processStartMs,
      "unsupported-language",
      `no shape pipeline for ${languageId}`,
    );
  }
  try {
    if (typeNames.length > 1) {
      const budgetSpecified = opts.budgetSpecified !== false;
      const effectiveBatchBudget = budgetSpecified ? opts.budget : DEFAULT_SHAPE_BATCH_BUDGET;
      const batchReply = (await requestWithRetry(
        workspaceRoot,
        "shapeBatch",
        {
          projectRoot: root,
          workspaceRoot,
          languageId,
          typeNames,
          budget: effectiveBatchBudget,
          budgetSpecified,
          waitReadyMs: opts.waitReadyMs,
          noWait: opts.noWait,
          ...(opts.noDoc === true ? {} : { docs: true }),
          ...(targetFile !== undefined ? { targetFile } : {}),
        },
        opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
      )) as { warming: true } | { items: DaemonBatchItem[] };
      if ("warming" in batchReply) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "warming",
          `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
          { languageId, projectRoot: root },
        );
      }
      return buildBatchShapeOutcome({
        rawItems: batchReply.items,
        languageId,
        projectRoot: root,
        workspaceRoot,
        started,
        processStartMs: opts.processStartMs,
        warnings: csharpWarningsFor(languageId, root, targetFile),
        budgetSpecified,
        budget: effectiveBatchBudget,
      });
    }

    const singleTypeName = typeNames[0];
    const result = (await requestWithRetry(
      workspaceRoot,
      "shape",
      {
        projectRoot: root,
        workspaceRoot,
        languageId,
        typeName: singleTypeName,
        budget: opts.budget,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
        ...(opts.noDoc === true ? {} : { docs: true }),
        ...(targetFile !== undefined ? { targetFile } : {}),
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as ShapeResult | { warming: true } | { ambiguous: true; candidates?: AmbiguousCandidate[] } | null;
    if (result !== null && "warming" in result && result.warming === true) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "warming",
        `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
        { languageId, projectRoot: root },
      );
    }
    if (result !== null && "ambiguous" in result && result.ambiguous === true) {
      const candidates = Array.isArray(result.candidates) ? result.candidates : [];
      const summary = formatCandidateSummary(candidates, ambiguousSummaryMaxBytes(opts.budget));
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "ambiguous-symbol",
        `multiple ${languageId} declarations named ${singleTypeName} found${summary ? ` (${summary})` : ""}`,
        { languageId, projectRoot: root, typeName: singleTypeName, candidates },
        csharpWarningsFor(languageId, root, targetFile),
      );
    }
    if (result === null) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no ${languageId} type named ${singleTypeName} resolved from ${root}`,
        undefined,
        csharpWarningsFor(languageId, root, targetFile),
      );
    }
    const bare = result as ShapeResult;
    const [shape = bare] = applyShapeDocs([bare], docSpareBytes(opts.budget, formatShapeText(bare, workspaceRoot)));
    const text = formatShapeText(shape, workspaceRoot);
    return {
      exitCode: EXIT_OK,
      text,
      envelope: {
        ok: true,
        command: "shape",
        result: shape,
        meta: {
          workspaceRoot,
          projectRoot: root,
          languageId,
          ...(opts.processStartMs !== undefined ? { coldStartMs: Math.max(0, started - opts.processStartMs) } : {}),
          queryMs: Date.now() - started,
          warnings: csharpWarningsFor(languageId, root, targetFile),
        },
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missing = isToolchainMissingError(err, message);
    return failure(
      workspaceRoot,
      started,
      opts.processStartMs,
      missing ? "toolchain-missing" : "daemon-error",
      message,
    );
  }
}
