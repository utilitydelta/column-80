/**
 * The `c80` CLI wire contract, shared by the CLI, the daemon (Session 1
 * phase 2) and the future MCP adapter. `--json` prints exactly one object of
 * this shape on stdout, never mixed with logs.
 *
 * Kept in its own module so the CLI entry and the daemon cannot drift on the
 * envelope the blind tests pin.
 */

export type CliCommand = "verify" | "shape" | "warm" | "status" | "stop";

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

/** Exit codes, frozen by the Phase 1 contract. */
export const EXIT_OK = 0;
export const EXIT_DIAGNOSTICS = 1;
export const EXIT_REFUSAL = 2;

// ---------------------------------------------------------------------------
// c80d wire (NDJSON over the per-repo socket). Phase 2.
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
  extractors?: ExtractorStatus[];
}

export interface WarmEntry {
  projectRoot: string;
  languageId: string;
  state: ExtractorState;
}

