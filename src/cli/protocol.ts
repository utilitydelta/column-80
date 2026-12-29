/**
 * The `c80` CLI wire contract, shared by the CLI, the `c80d` daemon, and the
 * future MCP adapter. `--json` prints exactly one object of this shape on
 * stdout, never mixed with logs.
 *
 * Kept in its own module so the CLI entry and the daemon cannot drift on the
 * envelope the blind tests pin.
 */

import type { BatchFindItem, BatchFindResult, FindEntry, FindResult } from "./findCore";
import type { ShapeResult } from "./shapeCore";
import type { CallerEntry, CallersResult, InactiveCfgCandidate, ReachEntry, UsageWindowEntry } from "./callersCore";
import type { RefEntry, RefsResult } from "./refsCore";
import type { OutlineCompaction, OutlineCompactionStage, OutlineResult, OutlineSymbol, OutlineSymbolKind } from "./outlineCore";
import type {
  BodyMacroGeneratedOrigin,
  BodyReexportOrigin,
  BodyResult,
  BodyTruncationCause,
  BodyVariant,
} from "./bodyCore";
import type { RustReexportOrigin } from "./rustReexports";
import type { ImportsSlice } from "./importsSlice";
import type { PackCallersSummary, PackDroppedItem, PackResult } from "./packCore";
import type {
  ActorStatBucket,
  StatBucket,
  StatEvent,
  StatEventInput,
  StatsDaemonMeta,
  StatsQuery,
  StatsResult,
  StatsSnapshot,
} from "./statsCore";

export type {
  ActorStatBucket,
  BatchFindItem,
  BatchFindResult,
  BodyMacroGeneratedOrigin,
  BodyReexportOrigin,
  BodyResult,
  BodyTruncationCause,
  BodyVariant,
  CallerEntry,
  CallersResult,
  FindEntry,
  FindResult,
  ImportsSlice,
  InactiveCfgCandidate,
  OutlineCompaction,
  OutlineCompactionStage,
  OutlineResult,
  OutlineSymbol,
  OutlineSymbolKind,
  PackCallersSummary,
  PackDroppedItem,
  PackResult,
  ReachEntry,
  RefEntry,
  RefsResult,
  RustReexportOrigin,
  StatBucket,
  StatEvent,
  StatEventInput,
  StatsDaemonMeta,
  StatsQuery,
  StatsResult,
  StatsSnapshot,
  UsageWindowEntry,
};

export interface BatchOutlineItem {
  file: string;
  ok: boolean;
  result?: OutlineResult;
  error?: CliError;
}

export interface BatchOutlineResult {
  batch: true;
  results: BatchOutlineItem[];
  /** True when one or more positional arguments expanded a directory (`c80 outline <dir...>`). */
  directory?: boolean;
  /** Total workspace-owned code files discovered across expanded targets before capping/budgeting. */
  totalFiles?: number;
  /** Number of discovered files omitted by `DEFAULT_OUTLINE_DIR_MAX_FILES` or `--budget`. */
  omittedFiles?: number;
  /** True when directory output was compacted into grouped one-line per-file summaries. */
  compacted?: boolean;
}

export type DirectoryOutlineResult = BatchOutlineResult & {
  directory: true;
  totalFiles: number;
  omittedFiles: number;
};

export interface BatchBodyItem {
  target: string;
  ok: boolean;
  result?: BodyResult;
  error?: CliError;
}

export interface BatchBodyResult {
  batch: true;
  results: BatchBodyItem[];
  truncated?: boolean;
  omittedCount?: number;
}

export interface BatchShapeItem {
  typeName: string;
  ok: boolean;
  result?: ShapeResult;
  error?: CliError;
}

export interface BatchShapeResult {
  batch: true;
  results: BatchShapeItem[];
}

export interface BatchCallersItem {
  target: string;
  ok: boolean;
  result?: CallersResult;
  error?: CliError;
}

export interface BatchCallersResult {
  batch: true;
  results: BatchCallersItem[];
  truncated?: boolean;
  omittedCount?: number;
}

export interface BatchRefsItem {
  target: string;
  ok: boolean;
  result?: RefsResult;
  error?: CliError;
}

export interface BatchRefsResult {
  batch: true;
  results: BatchRefsItem[];
  truncated?: boolean;
  omittedCount?: number;
}

export type CliCommand =
  | "find"
  | "verify"
  | "shape"
  | "callers"
  | "refs"
  | "outline"
  | "body"
  | "pack"
  | "skill"
  | "mcp"
  | "antigravity"
  | "stats"
  | "warm"
  | "status"
  | "stop";

export type CliErrorCode =
  | "usage"
  | "unsupported-language"
  | "ambiguous-language"
  | "not-found"
  | "ambiguous-symbol"
  | "warming"
  | "toolchain-missing"
  | "daemon-error"
  | "internal";

export type VerifyVerdict = "clean" | "errors" | "inapplicable" | "crashed";

/** One diagnostic as the CLI reports it. Lines and columns are 1-based. */
export interface CliDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: string;
  code?: string;
  message: string;
  rendered: string;
  /** True when the diagnostic's resolved file IS the file asked about. */
  inTargetFile: boolean;
}

export interface CliRemediation {
  file: string;
  hallucinationClass: string;
  payload: string;
  qualifyEdit?: { range: unknown; newText: string };
}

export interface VerifyResult {
  verdict: VerifyVerdict;
  file: string;
  languageId: string;
  projectRoot?: string;
  reason?: string;
  diagnostics: CliDiagnostic[];
  remediation?: CliRemediation[];
}

export interface BatchVerifyItem {
  file: string;
  ok: boolean;
  status: "ok" | "error";
  result?: VerifyResult;
  error?: CliError;
}

export interface BatchVerifyResult {
  batch: true;
  results: BatchVerifyItem[];
}

export interface CliMeta {
  workspaceRoot: string;
  projectRoot?: string;
  languageId?: string;
  coldStartMs?: number;
  syncMs?: number;
  queryMs: number;
  warnings: string[];
}

export interface CliError {
  code: CliErrorCode;
  message: string;
  details?: unknown;
}

export interface CliEnvelope<T = unknown> {
  ok: boolean;
  command: CliCommand;
  result?: T;
  error?: CliError;
  meta: CliMeta;
}

/** Exit codes, frozen by the CLI wire contract. */
export const EXIT_OK = 0;
export const EXIT_DIAGNOSTICS = 1;
export const EXIT_REFUSAL = 2;

// ---------------------------------------------------------------------------
// c80d wire (NDJSON over the per-repo socket).
// ---------------------------------------------------------------------------

export interface DaemonRequest {
  id: number | string;
  method: string;
  params?: unknown;
}

export interface DaemonError {
  code: string;
  message: string;
}

export type DaemonResponse =
  | { id: number | string; ok: true; result: unknown }
  | { id: number | string; ok: false; error: DaemonError };

export type ExtractorState = "warming" | "ready" | "error";

export interface ExtractorStatus {
  projectRoot: string;
  languageId: string;
  state: ExtractorState;
  trackedUris: number;
  invalidations: number;
  error?: string;
}

export interface DaemonStatus {
  running: boolean;
  pid?: number;
  socketPath: string;
  uptimeMs?: number;
  idleMs?: number;
  version?: string;
  extractors?: ExtractorStatus[];
}

export interface WarmEntry {
  projectRoot: string;
  languageId: string;
  state: ExtractorState;
}

