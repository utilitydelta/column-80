/**
 * Headless `c80 body` core: resolves any addressable symbol (callable or type /
 * constant / module) inside a file and slices ONLY its exact on-disk source
 * lines with optional doc comments, attributes/decorators, and `--max-lines`
 * truncation.
 *
 * Pure over an injected `DocumentSymbolCapable` seam so every language server
 * transport and unit-test fake shares identical slicing and truncation rules.
 */
import * as fs from "fs";
import { criticizeLangFor } from "../core/criticizeLang";
import { sliceFunction } from "../core/criticizeSlice";
import { attachRunStart, declarationHeadLine } from "../core/symbols";
import type { KindScheme } from "../core/tightenRatify";
import {
  resolveAnySymbolTarget,
  type AmbiguousCandidate,
  type CallableSpec,
  type DocumentSymbolCapable,
  type OutlineSymbolKind,
} from "./addressing";
import { canonicalRoot } from "./paths";

export interface BodyResult {
  symbol: string;
  kind: OutlineSymbolKind;
  file: string;
  languageId: string;
  /** 1-based inclusive start line of returned `body`. */
  startLine: number;
  /** 1-based inclusive end line of returned `body`. */
  endLine: number;
  /** 1-based declaration head line. */
  defLine: number;
  /** Full symbol span line count before `--max-lines`. */
  totalSymbolLines: number;
  truncated: boolean;
  /** Raw disk text (unnumbered) for lines `startLine..endLine`. */
  body: string;
}

export interface BodyParams {
  file: string;
  languageId: string;
  target: CallableSpec;
  noDoc: boolean;
  /** Non-negative line cap (0 = unlimited). */
  maxLines: number;
}

export type BodyOutcomeData =
  | { status: "ok"; result: BodyResult }
  | { status: "not-found"; message: string }
  | { status: "ambiguous"; candidates: AmbiguousCandidate[]; message: string };

export const DEFAULT_BODY_MAX_LINES = 0;

/** Advance downward from `triviaStart0` past leading doc/comment lines while
 *  preserving attached attributes (`#[...]`) and decorators (`@...`), stopping
 *  no later than `head0`. */
function skipLeadingDocComments(
  lines: readonly string[],
  triviaStart0: number,
  head0: number,
  languageId: string,
): number {
  const isPython = languageId === "python";
  let line = triviaStart0;
  let inBlock = false;
  while (line < head0) {
    const trimmed = (lines[line] ?? "").trim();
    if (inBlock) {
      if (trimmed.includes("*/")) {
        inBlock = false;
      }
      line++;
      continue;
    }
    if (trimmed === "") {
      line++;
      continue;
    }
    if (!isPython && trimmed.startsWith("//")) {
      line++;
      continue;
    }
    if (!isPython && trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) {
        inBlock = true;
      }
      line++;
      continue;
    }
    if (isPython && trimmed.startsWith("#")) {
      line++;
      continue;
    }
    break;
  }
  return Math.min(line, head0);
}

function hasBlankLineBetween(lines: readonly string[], from0: number, to0: number): boolean {
  for (let i = from0; i < to0; i++) {
    if ((lines[i] ?? "").trim() === "") {
      return true;
    }
  }
  return false;
}

export interface SymbolBodySlice {
  startLine: number;
  endLine: number;
  defLine: number;
  totalSymbolLines: number;
  truncated: boolean;
  body: string;
}

/** Pure line-span slicer for a resolved symbol. Reuses `sliceFunction` for
 *  callables when applicable and `attachRunStart` (`src/core/symbols.ts`) for
 *  multi-line attributes, decorators, block comments, and non-callable decls,
 *  guaranteeing the closing line of the LSP range is never lost. */
export function computeSymbolBodySpan(
  lines: readonly string[],
  opts: {
    symbol: string;
    defLine: number;
    rangeStartLine: number;
    rangeEndLine: number;
    isCallable: boolean;
    languageId: string;
    noDoc: boolean;
    maxLines: number;
  },
): SymbolBodySlice {
  const totalFileLines = lines.length;
  const maxIdx = Math.max(0, totalFileLines - 1);
  const defLine0 = Math.min(maxIdx, Math.max(0, opts.defLine - 1));
  const rangeStart0 = Math.min(maxIdx, Math.max(0, opts.rangeStartLine - 1));
  const rangeEnd0 = Math.min(maxIdx, Math.max(defLine0, opts.rangeEndLine - 1));

  const getLine = (idx: number): string => (idx >= 0 && idx < lines.length ? lines[idx] : "");
  const lineComments = opts.languageId === "python" ? ["#"] : [];
  const head0 = declarationHeadLine(getLine, Math.min(rangeStart0, defLine0), defLine0, lineComments);
  let withDocStart0 = attachRunStart(getLine, head0, lineComments);
  let fullEnd0 = rangeEnd0;

  if (opts.isCallable) {
    const lang = criticizeLangFor(opts.languageId);
    if (lang !== undefined) {
      const fn = sliceFunction(
        lines,
        Math.min(rangeStart0, head0) + 1,
        rangeEnd0 + 1,
        opts.symbol,
        lang,
      );
      if (fn !== undefined) {
        const slicedStart0 = Math.max(0, fn.startLine - 1);
        const slicedEnd0 = Math.min(maxIdx, slicedStart0 + fn.lines.length - 1);
        if (
          opts.languageId !== "python" &&
          slicedStart0 < withDocStart0 &&
          !hasBlankLineBetween(lines, slicedStart0, withDocStart0)
        ) {
          withDocStart0 = slicedStart0;
        }
        if (slicedEnd0 > fullEnd0) {
          fullEnd0 = slicedEnd0;
        }
      }
    }
  }

  const fullStart0 = opts.noDoc
    ? skipLeadingDocComments(lines, withDocStart0, head0, opts.languageId)
    : withDocStart0;

  const startLine = fullStart0 + 1;
  const fullEndLine = fullEnd0 + 1;
  const totalSymbolLines = fullEndLine - startLine + 1;
  const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 0;
  const truncated = maxLines > 0 && totalSymbolLines > maxLines;
  const endLine = truncated ? startLine + maxLines - 1 : fullEndLine;
  const body = lines.slice(fullStart0, endLine).join("\n");

  return {
    startLine,
    endLine,
    defLine: defLine0 + 1,
    totalSymbolLines,
    truncated,
    body,
  };
}

/** Execute `c80 body` against a ready extractor. Callers in `c80d` must
 *  perform `ensureOpen` (under `withWrite`) and `disk.sync` before entering
 *  `pool.withRead` and hold `withRead` across this entire call. */
export async function bodyWithExtractor(
  extractor: DocumentSymbolCapable,
  params: BodyParams,
  kindScheme: KindScheme = "lsp",
): Promise<BodyOutcomeData> {
  const canonFile = canonicalRoot(params.file);
  let rawText: string;
  try {
    rawText = fs.readFileSync(canonFile, "utf8");
  } catch {
    return { status: "not-found", message: `file not found: ${params.file}` };
  }

  const normalized = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.length === 0
      ? []
      : normalized.split("\n");

  const resolved = await resolveAnySymbolTarget(extractor, canonFile, params.target, kindScheme, params.languageId);
  if (resolved.status !== "ok") {
    return resolved;
  }

  const target = resolved.target;
  const sliced = computeSymbolBodySpan(lines, {
    symbol: target.symbol,
    defLine: target.defLine,
    rangeStartLine: target.rangeStartLine,
    rangeEndLine: target.rangeEndLine,
    isCallable: target.isCallable,
    languageId: params.languageId,
    noDoc: params.noDoc,
    maxLines: params.maxLines,
  });

  return {
    status: "ok",
    result: {
      symbol: target.symbol,
      kind: target.kind,
      file: canonFile,
      languageId: params.languageId,
      startLine: sliced.startLine,
      endLine: sliced.endLine,
      defLine: sliced.defLine,
      totalSymbolLines: sliced.totalSymbolLines,
      truncated: sliced.truncated,
      body: sliced.body,
    },
  };
}
