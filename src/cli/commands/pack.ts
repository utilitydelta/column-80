/**
 * `c80 pack <target>` — one-shot budgeted semantic working set (`body` + mined
 * & deduped `shapes` + direct workspace `reach` + direct `callers` summary and
 * optional workspace-only `--usages`) in a single warm daemon request.
 */
import * as fs from "fs";
import * as path from "path";
import {
  ambiguousSummaryMaxBytes,
  formatCandidateSummary,
  parseCallableTargetSpec,
  type AmbiguousCandidate,
  type CallableSpec,
} from "../addressing";
import { isInsideWorkspace } from "../callersCore";
import { requestWithRetry } from "../daemonClient";
import { languageForFile } from "../language";
import {
  DEFAULT_PACK_BUDGET,
  DEFAULT_PACK_MAX_CALLERS,
  DEFAULT_PACK_MAX_LINES,
  DEFAULT_PACK_MAX_TYPES,
  formatPackText,
  type PackOutcomeData,
  type PackResult,
} from "../packCore";
import { canonicalRoot, repoRootFor, resolveCommandFilePath, validateExplicitRoot } from "../paths";
import { projectRootForFile } from "../projectPool";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { inactiveFeatureWarningsFor } from "../rustFeatures";
import { EXIT_OK, EXIT_REFUSAL, type CliEnvelope, type CliErrorCode } from "../protocol";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "../verbatimWindows";

export interface PackOptions {
  target: string;
  budget: number;
  maxTypes: number;
  maxLines: number;
  maxCallers: number;
  context?: number;
  withImports?: boolean;
  noShapes: boolean;
  noReach: boolean;
  noCallers: boolean;
  noTests?: boolean;
  usages: boolean;
  root?: string;
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface PackOutcome {
  exitCode: number;
  envelope: CliEnvelope<PackResult>;
  text: string;
}

const PACK_LANGUAGES = new Set([
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
]);

function resolveTargetFilePath(rawFile: string, cwd: string, explicitRoot?: string): string {
  return resolveCommandFilePath(rawFile, cwd, explicitRoot);
}

export { formatPackText };

function failure(
  workspaceRoot: string,
  started: number,
  processStartMs: number | undefined,
  code: CliErrorCode,
  message: string,
  details?: unknown,
  warnings?: string[],
): PackOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: `${code}: ${message}`,
    envelope: {
      ok: false,
      command: "pack",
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

export async function runPack(opts: PackOptions): Promise<PackOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  const explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  const fallbackWorkspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

  if (opts.usages && opts.noCallers) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--usages cannot be combined with --no-callers",
    );
  }
  const ignoredNoTestsWarnings =
    opts.noTests && opts.noCallers ? ["--no-tests ignored because --no-callers is set"] : [];
  const effectiveNoTests = opts.noTests === true && !opts.noCallers;
  if (!Number.isInteger(opts.budget) || opts.budget < 0) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--budget must be a non-negative integer",
    );
  }
  if (!Number.isInteger(opts.maxTypes) || opts.maxTypes < 0) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--max-types must be a non-negative integer",
    );
  }
  if (!Number.isInteger(opts.maxLines) || opts.maxLines < 0) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--max-lines must be a non-negative integer",
    );
  }
  if (!Number.isInteger(opts.maxCallers) || opts.maxCallers < 1) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--max-callers must be a positive integer",
    );
  }
  if (
    opts.context !== undefined &&
    (!Number.isInteger(opts.context) || opts.context < MIN_CONTEXT_LINES || opts.context > MAX_CONTEXT_LINES)
  ) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      `--context must be an integer between ${MIN_CONTEXT_LINES} and ${MAX_CONTEXT_LINES}`,
    );
  }

  const parsed = parseCallableTargetSpec(opts.target);
  if (parsed === undefined) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      `invalid target '${opts.target}'; expected <file>::<symbol> or <file>:<line>`,
    );
  }

  let validatedRoot = explicitRoot;
  if (opts.root !== undefined) {
    const rootCheck = validateExplicitRoot(opts.root);
    if (!rootCheck.ok) {
      return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "not-found", rootCheck.message);
    }
    validatedRoot = rootCheck.canonical;
  }

  const targetFile = resolveTargetFilePath(parsed.filePath, cwdRoot, validatedRoot);
  const workspaceRoot = validatedRoot ?? repoRootFor(targetFile, cwdRoot);

  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(targetFile);
  } catch {
    stat = undefined;
  }
  if (stat === undefined || !stat.isFile()) {
    return failure(workspaceRoot, started, opts.processStartMs, "not-found", `file not found: ${parsed.filePath}`);
  }

  const languageId = languageForFile(targetFile);
  if (languageId === undefined || !PACK_LANGUAGES.has(languageId)) {
    return failure(
      workspaceRoot,
      started,
      opts.processStartMs,
      "unsupported-language",
      `no pack extractor handles ${path.extname(targetFile) || "this file type"}`,
    );
  }

  const projectRoot = canonicalRoot(
    projectRootForFile(targetFile, languageId) ??
      (isInsideWorkspace(targetFile, workspaceRoot) ? workspaceRoot : path.dirname(targetFile)),
  );
  const spec: CallableSpec =
    parsed.kind === "symbol"
      ? { kind: "symbol", symbolSpec: parsed.symbolSpec }
      : { kind: "line", line: parsed.line };

  const effectiveBudget = opts.budget ?? DEFAULT_PACK_BUDGET;

  try {
    const reply = (await requestWithRetry(
      workspaceRoot,
      "pack",
      {
        projectRoot,
        workspaceRoot,
        languageId,
        file: targetFile,
        target: spec,
        budget: effectiveBudget,
        maxTypes: opts.maxTypes ?? DEFAULT_PACK_MAX_TYPES,
        maxLines: opts.maxLines ?? DEFAULT_PACK_MAX_LINES,
        maxCallers: opts.maxCallers ?? DEFAULT_PACK_MAX_CALLERS,
        ...(opts.context !== undefined ? { context: opts.context } : {}),
        withImports: opts.withImports === true,
        noShapes: opts.noShapes,
        noReach: opts.noReach,
        noCallers: opts.noCallers,
        noTests: effectiveNoTests,
        usages: opts.usages,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as PackOutcomeData | { warming: true };

    if ("warming" in reply && reply.warming === true) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "warming",
        `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
        { languageId, projectRoot },
      );
    }

    const outcome = reply as PackOutcomeData;
    if (outcome.status === "not-found") {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        outcome.message,
        undefined,
        csharpWarningsFor(languageId, projectRoot, targetFile),
      );
    }
    if (outcome.status === "ambiguous") {
      const candidates: AmbiguousCandidate[] = Array.isArray(outcome.candidates) ? outcome.candidates : [];
      const summary = formatCandidateSummary(candidates, ambiguousSummaryMaxBytes(effectiveBudget));
      const msg = summary ? `${outcome.message} (${summary})` : outcome.message;
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "ambiguous-symbol",
        msg,
        {
          languageId,
          projectRoot,
          file: targetFile,
          candidates,
        },
        csharpWarningsFor(languageId, projectRoot, targetFile),
      );
    }

    const result = outcome.result;
    const warnings = [
      ...csharpWarningsFor(languageId, projectRoot, targetFile),
      ...ignoredNoTestsWarnings,
      ...inactiveFeatureWarningsFor(result.callers?.inactiveCfgCandidates, result.callers?.unverifiedReason),
    ];
    return {
      exitCode: EXIT_OK,
      text: formatPackText(result, workspaceRoot),
      envelope: {
        ok: true,
        command: "pack",
        result,
        meta: {
          workspaceRoot,
          projectRoot,
          languageId,
          ...(opts.processStartMs !== undefined ? { coldStartMs: Math.max(0, started - opts.processStartMs) } : {}),
          queryMs: Date.now() - started,
          warnings,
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
