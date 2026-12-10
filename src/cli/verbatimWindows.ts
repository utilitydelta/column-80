/**
 * Verbatim disk-line window slicer for CLI usage and reference snippets.
 *
 * Unlike `src/core/usageWindows.ts` (which dedents lines for FIM/repair prompt
 * injection), CLI windows preserve exact on-disk leading indentation (`\t` and
 * spaces byte-for-byte) so emitted snippets work directly as exact-whitespace
 * edit anchors without follow-up file reads.
 */
import * as fs from "fs";

export const DEFAULT_USAGE_CONTEXT = 2;
export const MIN_CONTEXT_LINES = 0;
export const MAX_CONTEXT_LINES = 20;

/** One workspace-filtered reference/usage site. `line` is 0-based. */
export interface VerbatimSite {
  file: string;
  line: number;
}

/** One emitted verbatim disk window with 1-based inclusive line bounds. */
export interface VerbatimWindow {
  file: string;
  /** 1-based inclusive start line on disk. */
  startLine: number;
  /** 1-based inclusive end line on disk. */
  endLine: number;
  /** Exact verbatim disk lines `startLine..endLine`, CRLF normalized to `\n`. */
  text: string;
}

export interface VerbatimWindowOptions {
  /** Context lines above each site (clamped to `>= 0`). */
  linesBefore: number;
  /** Context lines below each site (clamped to `>= 0`). */
  linesAfter: number;
  /** Maximum number of emitted windows (`<= 0` means unlimited). */
  maxWindows: number;
  /** Hard rendered character/byte ceiling across all emitted windows (`<= 0` means unlimited). */
  maxChars: number;
  /** Optional site to exclude (e.g., the declaration line itself). */
  exclude?: VerbatimSite;
  /** Optional per-window header overhead accounted against `maxChars` (default `0`). */
  perWindowChars?: number;
  /** Optional exact per-window header length callback (overrides `perWindowChars` when provided). */
  windowHeaderChars?: (file: string, startLine: number, endLine: number) => number;
  /** When true, measure text lengths in UTF-8 bytes instead of UTF-16 code units. */
  measureBytes?: boolean;
  /** When true, stop admitting further sites once `maxWindows` or `maxChars` is exceeded
   *  so trailing sites never leapfrog a dropped higher-priority site. */
  stopOnBudgetOverflow?: boolean;
  /** Optional callback invoked with the 0-based index of each admitted site in `sites`. */
  onSiteAdmitted?: (siteIndex: number) => void;
  /** Optional injected UTF-8 file reader (default: `fs.readFileSync`). */
  readFileText?: (file: string) => string | undefined;
  /** Optional injected normalized line reader (overrides `readFileText` when supplied). */
  readLines?: (file: string) => readonly string[] | undefined;
}

export interface VerbatimWindowsResult {
  windows: VerbatimWindow[];
  truncated: boolean;
}

/** Split UTF-8 source text into normalized disk lines (BOM stripped, CRLF/CR
 *  normalized to `\n`, single trailing empty element after final newline removed)
 *  while preserving all leading and trailing horizontal whitespace byte-for-byte. */
export function splitNormalizedLines(rawText: string): string[] {
  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.length === 0) {
    return [];
  }
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function defaultReadFileText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function normalizeInjectedLines(lines: readonly string[]): string[] {
  const out = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out[i] = line.endsWith("\r") ? line.slice(0, -1) : line;
  }
  return out;
}

function sliceMeasuredLength(
  lines: readonly string[],
  start0: number,
  end0: number,
  measureBytes: boolean,
): number {
  let len = Math.max(0, end0 - start0);
  if (measureBytes) {
    for (let i = start0; i <= end0; i++) {
      len += Buffer.byteLength(lines[i], "utf8");
    }
  } else {
    for (let i = start0; i <= end0; i++) {
      len += lines[i].length;
    }
  }
  return len;
}

function totalUsedChars(textChars: number, headerChars: number, windowCount: number): number {
  if (windowCount <= 0) {
    return 0;
  }
  return textChars + headerChars + (windowCount - 1);
}

interface PendingInterval {
  file: string;
  start0: number;
  end0: number;
  minTarget0: number;
  maxTarget0: number;
  firstOrder: number;
  charLen: number;
  headerLen: number;
}

/**
 * Slice exact verbatim disk-indented windows around `sites`, coalescing
 * overlapping or adjacent windows in the same file while preserving caller
 * priority order and dropping whole windows whenever `maxWindows` or `maxChars`
 * would be exceeded.
 */
export function collectVerbatimWindows(
  sites: readonly VerbatimSite[],
  options: VerbatimWindowOptions,
): VerbatimWindowsResult {
  if (sites.length === 0) {
    return { windows: [], truncated: false };
  }

  const linesBefore = Number.isFinite(options.linesBefore) ? Math.max(0, Math.floor(options.linesBefore)) : 0;
  const linesAfter = Number.isFinite(options.linesAfter) ? Math.max(0, Math.floor(options.linesAfter)) : 0;
  const maxWindows = Number.isFinite(options.maxWindows) ? Math.floor(options.maxWindows) : 0;
  const maxChars = Number.isFinite(options.maxChars) ? Math.floor(options.maxChars) : 0;
  const perWindowChars =
    options.perWindowChars !== undefined && Number.isFinite(options.perWindowChars)
      ? Math.max(0, Math.floor(options.perWindowChars))
      : 0;
  const measureHeader = (file: string, start0: number, end0: number): number => {
    if (options.windowHeaderChars === undefined) {
      return perWindowChars;
    }
    const raw = options.windowHeaderChars(file, start0 + 1, end0 + 1);
    return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
  };
  const measureBytes = options.measureBytes === true;
  const stopOnBudgetOverflow = options.stopOnBudgetOverflow === true;
  const onSiteAdmitted = options.onSiteAdmitted;
  const exclude = options.exclude;
  const readFileText = options.readFileText ?? defaultReadFileText;

  const lineCache = new Map<string, readonly string[] | undefined>();
  const getLines = (file: string): readonly string[] | undefined => {
    if (lineCache.has(file)) {
      return lineCache.get(file);
    }
    let lines: readonly string[] | undefined;
    if (options.readLines !== undefined) {
      const provided = options.readLines(file);
      lines = provided !== undefined ? normalizeInjectedLines(provided) : undefined;
    } else {
      const raw = readFileText(file);
      lines = raw !== undefined ? splitNormalizedLines(raw) : undefined;
    }
    lineCache.set(file, lines);
    return lines;
  };

  // Single global priority-order pass: each site is coalesced into already-
  // accepted same-file intervals or admitted standalone only if global
  // `maxWindows` and `maxChars` stay within bounds, so lower-priority sites
  // can never inflate or evict higher-priority sites in any file.
  const acceptedByFile = new Map<string, PendingInterval[]>();
  let windowCount = 0;
  let totalTextChars = 0;
  let totalHeaderChars = 0;
  let truncated = false;

  for (let order = 0; order < sites.length; order++) {
    const site = sites[order];
    if (!Number.isInteger(site.line) || site.line < 0) {
      continue;
    }
    if (exclude !== undefined && site.file === exclude.file && site.line === exclude.line) {
      continue;
    }
    const lines = getLines(site.file);
    if (lines === undefined || site.line >= lines.length) {
      continue;
    }

    let start0 = Math.max(0, site.line - linesBefore);
    let end0 = Math.min(lines.length - 1, site.line + linesAfter);

    // Trim leading/trailing blank lines strictly outside the target line so
    // blank separator lines do not glue unrelated sites together while always
    // keeping the target line itself and any internal blank lines.
    while (start0 < site.line && lines[start0].trim() === "") {
      start0 += 1;
    }
    while (end0 > site.line && lines[end0].trim() === "") {
      end0 -= 1;
    }

    let accepted = acceptedByFile.get(site.file);
    let minStart0 = start0;
    let maxEnd0 = end0;
    let minTarget0 = site.line;
    let maxTarget0 = site.line;
    let firstOrder = order;
    let overlapCount = 0;
    let oldLenSum = 0;
    let oldHeaderSum = 0;

    if (accepted !== undefined) {
      for (const iv of accepted) {
        if (iv.start0 <= end0 + 1 && start0 <= iv.end0 + 1) {
          overlapCount += 1;
          oldLenSum += iv.charLen;
          oldHeaderSum += iv.headerLen;
          if (iv.start0 < minStart0) minStart0 = iv.start0;
          if (iv.end0 > maxEnd0) maxEnd0 = iv.end0;
          if (iv.minTarget0 < minTarget0) minTarget0 = iv.minTarget0;
          if (iv.maxTarget0 > maxTarget0) maxTarget0 = iv.maxTarget0;
          if (iv.firstOrder < firstOrder) firstOrder = iv.firstOrder;
        }
      }
    }

    if (overlapCount === 0) {
      const candLen = sliceMeasuredLength(lines, start0, end0, measureBytes);
      const candHeader = measureHeader(site.file, start0, end0);
      const newWinCount = windowCount + 1;
      const newTextChars = totalTextChars + candLen;
      const newHeaderChars = totalHeaderChars + candHeader;
      if (
        (maxWindows > 0 && newWinCount > maxWindows) ||
        (maxChars > 0 && totalUsedChars(newTextChars, newHeaderChars, newWinCount) > maxChars)
      ) {
        truncated = true;
        if (stopOnBudgetOverflow) {
          break;
        }
        continue;
      }
      if (accepted === undefined) {
        accepted = [];
        acceptedByFile.set(site.file, accepted);
      }
      accepted.push({
        file: site.file,
        start0,
        end0,
        minTarget0: site.line,
        maxTarget0: site.line,
        firstOrder: order,
        charLen: candLen,
        headerLen: candHeader,
      });
      windowCount = newWinCount;
      totalTextChars = newTextChars;
      totalHeaderChars = newHeaderChars;
      onSiteAdmitted?.(order);
      continue;
    }

    while (minStart0 < minTarget0 && lines[minStart0].trim() === "") {
      minStart0 += 1;
    }
    while (maxEnd0 > maxTarget0 && lines[maxEnd0].trim() === "") {
      maxEnd0 -= 1;
    }

    const mergedLen = sliceMeasuredLength(lines, minStart0, maxEnd0, measureBytes);
    const mergedHeader = measureHeader(site.file, minStart0, maxEnd0);
    const newWinCount = windowCount - overlapCount + 1;
    const newTextChars = totalTextChars - oldLenSum + mergedLen;
    const newHeaderChars = totalHeaderChars - oldHeaderSum + mergedHeader;
    if (maxChars > 0 && totalUsedChars(newTextChars, newHeaderChars, newWinCount) > maxChars) {
      truncated = true;
      if (stopOnBudgetOverflow) {
        break;
      }
      continue;
    }

    const merged: PendingInterval = {
      file: site.file,
      start0: minStart0,
      end0: maxEnd0,
      minTarget0,
      maxTarget0,
      firstOrder,
      charLen: mergedLen,
      headerLen: mergedHeader,
    };
    const nextAccepted: PendingInterval[] = [];
    let inserted = false;
    for (const iv of accepted!) {
      if (iv.start0 <= end0 + 1 && start0 <= iv.end0 + 1) {
        if (!inserted) {
          nextAccepted.push(merged);
          inserted = true;
        }
      } else {
        nextAccepted.push(iv);
      }
    }
    acceptedByFile.set(site.file, nextAccepted);
    windowCount = newWinCount;
    totalTextChars = newTextChars;
    totalHeaderChars = newHeaderChars;
    onSiteAdmitted?.(order);
  }

  const emitted: PendingInterval[] = [];
  for (const list of acceptedByFile.values()) {
    for (const iv of list) {
      emitted.push(iv);
    }
  }
  emitted.sort((a, b) => a.firstOrder - b.firstOrder || a.file.localeCompare(b.file) || a.start0 - b.start0);

  const windows: VerbatimWindow[] = [];
  for (const item of emitted) {
    const lines = getLines(item.file);
    if (lines === undefined || item.start0 < 0 || item.end0 >= lines.length) {
      continue;
    }
    windows.push({
      file: item.file,
      startLine: item.start0 + 1,
      endLine: item.end0 + 1,
      text: lines.slice(item.start0, item.end0 + 1).join("\n"),
    });
  }

  return { windows, truncated };
}
