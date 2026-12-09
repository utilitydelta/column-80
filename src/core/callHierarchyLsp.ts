/**
 * Shared headless LSP Call Hierarchy wire types, capability inspection, and
 * transport capability interface.
 *
 * Kept pure (no vscode, no I/O) so `RaLspExtractor`, `GoLspExtractor`,
 * `PyLspExtractor`, and `TsLsExtractor` share one wire shape and one honesty
 * contract: `prepareCallHierarchy` and `incomingCalls` propagate server errors
 * and timeouts rather than folding them into `[]`, because an empty array is
 * indistinguishable from a proven-zero caller set.
 */
import type { SourceCursor } from "./extraction";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

/** LSP `CallHierarchyItem`. `data` is preserved verbatim so round-tripping an
 *  item back into `callHierarchy/incomingCalls` keeps server-attached state. */
export interface CallHierarchyItem {
  name: string;
  kind: number;
  tags?: number[];
  detail?: string;
  uri: string;
  range: LspRange;
  selectionRange: LspRange;
  data?: unknown;
}

export interface CallHierarchyIncomingCall {
  from: CallHierarchyItem;
  fromRanges: LspRange[];
}

/** Shared call-hierarchy transport contract across stdio LSP clients and the
 *  in-process TypeScript language service. */
export interface CallHierarchyCapable {
  supportsCallHierarchy(): boolean;
  prepareCallHierarchy(cursor: SourceCursor): Promise<CallHierarchyItem[]>;
  incomingCalls(item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]>;
}

/** Standard LSP 3.16+ `textDocument.callHierarchy` client capability block. */
export function callHierarchyClientCapabilities(): { dynamicRegistration: boolean } {
  return { dynamicRegistration: false };
}

/** True when `initialize` `result.capabilities.callHierarchyProvider` advertises
 *  support (either `true` or a non-null `CallHierarchyOptions` object). */
export function hasCallHierarchyCapability(serverCapabilities: unknown): boolean {
  if (serverCapabilities === null || typeof serverCapabilities !== "object") {
    return false;
  }
  const provider = (serverCapabilities as { callHierarchyProvider?: unknown }).callHierarchyProvider;
  if (provider === true) {
    return true;
  }
  return provider !== null && typeof provider === "object";
}

function parseLspPosition(raw: unknown): LspPosition | undefined {
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const { line, character } = raw as { line?: unknown; character?: unknown };
  if (typeof line !== "number" || typeof character !== "number" || !Number.isFinite(line) || !Number.isFinite(character)) {
    return undefined;
  }
  return { line, character };
}

export function parseLspRange(raw: unknown): LspRange | undefined {
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const { start, end } = raw as { start?: unknown; end?: unknown };
  const parsedStart = parseLspPosition(start);
  const parsedEnd = parseLspPosition(end);
  if (parsedStart === undefined || parsedEnd === undefined) {
    return undefined;
  }
  return { start: parsedStart, end: parsedEnd };
}

export function parseCallHierarchyItem(raw: unknown): CallHierarchyItem | undefined {
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw as {
    name?: unknown;
    kind?: unknown;
    tags?: unknown;
    detail?: unknown;
    uri?: unknown;
    range?: unknown;
    selectionRange?: unknown;
    data?: unknown;
  };
  if (typeof obj.name !== "string" || typeof obj.uri !== "string") {
    return undefined;
  }
  const range = parseLspRange(obj.range);
  const selectionRange = parseLspRange(obj.selectionRange);
  if (range === undefined || selectionRange === undefined) {
    return undefined;
  }
  const item: CallHierarchyItem = {
    name: obj.name,
    kind: typeof obj.kind === "number" && Number.isFinite(obj.kind) ? obj.kind : 12,
    uri: obj.uri,
    range,
    selectionRange,
  };
  if (Array.isArray(obj.tags) && obj.tags.every((t) => typeof t === "number")) {
    item.tags = [...obj.tags];
  }
  if (typeof obj.detail === "string") {
    item.detail = obj.detail;
  }
  if (obj.data !== undefined) {
    item.data = obj.data;
  }
  return item;
}

export function parseCallHierarchyItems(raw: unknown): CallHierarchyItem[] {
  if (raw === null || raw === undefined) {
    return [];
  }
  const list = Array.isArray(raw) ? raw : [raw];
  const out: CallHierarchyItem[] = [];
  for (const entry of list) {
    const item = parseCallHierarchyItem(entry);
    if (item !== undefined) {
      out.push(item);
    }
  }
  return out;
}

export function parseIncomingCalls(raw: unknown): CallHierarchyIncomingCall[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: CallHierarchyIncomingCall[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") {
      continue;
    }
    const obj = entry as { from?: unknown; fromRanges?: unknown };
    const from = parseCallHierarchyItem(obj.from);
    if (from === undefined) {
      continue;
    }
    const fromRanges: LspRange[] = [];
    if (Array.isArray(obj.fromRanges)) {
      for (const r of obj.fromRanges) {
        const parsed = parseLspRange(r);
        if (parsed !== undefined) {
          fromRanges.push(parsed);
        }
      }
    }
    out.push({ from, fromRanges });
  }
  return out;
}
