/**
 * `c80 callers <target...>` — headless call hierarchy, blast count, workspace-only
 * usage windows (`--usages`), opt-in callee reach (`--reach`), inactive Rust
 * `#[cfg(feature)]` candidate surfacing, and multi-target batching.
 */
import * as fs from "fs";
import * as path from "path";
import {
  AMBIGUOUS_BATCH_SHELL_SAFE_BYTES,
  ambiguousSummaryMaxBytes,
  classifyTargetInput,
  formatCandidateSummary,
  parseCallableTargetSpec,
  parseRustImplSpec,
  parseRustTraitImplMemberSpec,
  type AmbiguousCandidate,
  type CallableSpec,
} from "../addressing";
import {
  applyBatchCallersBudget,
  applyCallersBudget,
  DEFAULT_CALLERS_BUDGET,
  DEFAULT_MAX_CALLERS,
  formatBatchCallersOmittedFooter,
  formatCallersText,
  isInsideWorkspace,
  type CallersOutcomeData,
  type CallersResult,
} from "../callersCore";
import { requestWithRetry } from "../daemonClient";
import { languageForFile, parseLanguageFlag, VALID_LANGUAGE_FLAG_LIST } from "../language";
import { canonicalRoot, repoRootFor, resolveCommandFilePath, validateExplicitRoot } from "../paths";
import { projectRootForFile } from "../projectPool";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { inactiveFeatureWarningsFor } from "../rustFeatures";
import {
  EXIT_OK,
  EXIT_REFUSAL,
  type BatchCallersItem,
  type BatchCallersResult,
  type CliEnvelope,
  type CliErrorCode,
} from "../protocol";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "../verbatimWindows";

export { formatCallersText };

export interface CallersOptions {
  target?: string;
  targets?: string[];
  usages: boolean;
  context?: number;
  reach: boolean;
  maxCallers: number;
  budget?: number;
  budgetSpecified?: boolean;
  noTests?: boolean;
  lang?: string;
  root?: string;
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface CallersOutcome {
  exitCode: number;
  envelope: CliEnvelope<CallersResult | BatchCallersResult>;
  text: string;
}

export type DaemonCallersBatchItem =
  | { target: string; status: "ok"; result: CallersResult }
  | { target: string; status: "not-found"; message: string }
  | { target: string; status: "ambiguous"; candidates?: AmbiguousCandidate[]; message: string }
  | { target: string; status: "unsupported-language"; message: string }
  | { target: string; status: "warming"; languageId?: string; projectRoot?: string; message: string }
  | { target: string; status: "error"; message: string; errorCode?: string };

const CALLERS_LANGUAGES = new Set([
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
]);

function mergeWarnings(...lists: ReadonlyArray<readonly string[] | undefined>): string[] {
  const seen = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) {
      continue;
    }
    for (const entry of list) {
      if (typeof entry === "string" && entry.length > 0) {
        seen.add(entry);
      }
    }
  }
  return [...seen];
}

function failure(
  workspaceRoot: string,
  started: number,
  processStartMs: number | undefined,
  code: CliErrorCode,
  message: string,
  details?: unknown,
  warnings?: string[],
): CallersOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: `${code}: ${message}`,
    envelope: {
      ok: false,
      command: "callers",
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

/** Assemble the batch CLI envelope, `\n---\n`-separated text output, and exit
 *  code (`0` if at least one target resolved, `2` if all failed). */
export function buildBatchCallersOutcome(params: {
  items: readonly BatchCallersItem[];
  workspaceRoot: string;
  started: number;
  processStartMs?: number;
  warnings?: string[];
  truncated?: boolean;
  omittedCount?: number;
}): CallersOutcome {
  const { items, workspaceRoot, started, processStartMs, warnings, truncated, omittedCount } = params;
  const textSections = items.map((item) => {
    if (item.ok && item.result !== undefined) {
      return formatCallersText(item.result, workspaceRoot);
    }
    const err = item.error ?? { code: "internal" as CliErrorCode, message: "callers failed" };
    return `${item.target}: ${err.code}: ${err.message}`;
  });

  const anyOk = items.some((item) => item.ok);
  const hasOmitted = omittedCount !== undefined && omittedCount > 0;
  const batchResult: BatchCallersResult = {
    batch: true,
    results: [...items],
    ...(truncated === true || hasOmitted ? { truncated: true } : {}),
    ...(hasOmitted ? { omittedCount } : {}),
  };
  const joinedText = `${textSections.join("\n---\n")}${hasOmitted ? formatBatchCallersOmittedFooter(omittedCount) : ""}`;
  const meta = {
    workspaceRoot,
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
        command: "callers",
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
      command: "callers",
      result: batchResult,
      error: {
        code: firstCode,
        message: `all ${items.length} callers queries failed`,
        details: batchResult,
      },
      meta,
    },
  };
}

/** Apply batch `--budget` first, then compute inactive-feature warnings from the
 *  surviving post-budget items so `meta.warnings` shown counts always match
 *  `result.results[*].result` and `unverifiedReason`. */
export function finalizeBatchCallersOutcome(params: {
  items: readonly BatchCallersItem[];
  workspaceRoot: string;
  started: number;
  processStartMs?: number;
  effectiveBudget: number;
  budgetSpecified: boolean;
  baseWarnings?: readonly string[];
}): CallersOutcome {
  const { items, workspaceRoot, started, processStartMs, effectiveBudget, budgetSpecified, baseWarnings } = params;
  const budgeted = applyBatchCallersBudget({
    items,
    budget: effectiveBudget,
    workspaceRoot,
    budgetSpecified,
  });

  const warningSet = new Set<string>(baseWarnings ?? []);
  for (const item of budgeted.items) {
    if (item.ok && item.result !== undefined) {
      for (const w of inactiveFeatureWarningsFor(item.result.inactiveCfgCandidates, item.result.unverifiedReason)) {
        warningSet.add(w);
      }
    }
  }

  return buildBatchCallersOutcome({
    items: budgeted.items,
    workspaceRoot,
    started,
    processStartMs,
    warnings: [...warningSet],
    truncated: budgeted.truncated,
    omittedCount: budgeted.omittedCount,
  });
}

function mapDaemonCallersItem(
  raw: DaemonCallersBatchItem,
  fallbackTarget: string,
  summaryMaxBytes?: number,
): BatchCallersItem {
  const target = raw.target || fallbackTarget;
  if (raw.status === "ok") {
    return { target, ok: true, result: raw.result };
  }
  if (raw.status === "ambiguous") {
    const candidates = Array.isArray(raw.candidates) ? raw.candidates : [];
    const summary = formatCandidateSummary(candidates, summaryMaxBytes);
    const message = summary ? `${raw.message} (${summary})` : raw.message;
    return {
      target,
      ok: false,
      error: {
        code: "ambiguous-symbol",
        message,
        details: { target, candidates },
      },
    };
  }
  if (raw.status === "not-found") {
    return { target, ok: false, error: { code: "not-found", message: raw.message } };
  }
  if (raw.status === "unsupported-language") {
    return { target, ok: false, error: { code: "unsupported-language", message: raw.message } };
  }
  if (raw.status === "warming") {
    return {
      target,
      ok: false,
      error: {
        code: "warming",
        message: raw.message,
        ...(raw.languageId !== undefined
          ? { details: { languageId: raw.languageId, projectRoot: raw.projectRoot } }
          : {}),
      },
    };
  }
  const missing = isToolchainMissingError(undefined, raw.message, raw.errorCode);
  return {
    target,
    ok: false,
    error: { code: missing ? "toolchain-missing" : "daemon-error", message: raw.message },
  };
}

function resolveTargetFilePath(rawFile: string, cwd: string, explicitRoot?: string): string {
  return resolveCommandFilePath(rawFile, cwd, explicitRoot);
}

export async function runCallers(opts: CallersOptions): Promise<CallersOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  let explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  let fallbackWorkspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

  const targets =
    opts.targets !== undefined ? opts.targets : opts.target !== undefined ? [opts.target] : [];
  if (targets.length === 0) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "callers needs at least one target (<file>::<symbol> or <file>:<line>)",
    );
  }
  if (targets.some((t) => typeof t !== "string" || t.trim().length === 0)) {
    return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", "callers target must not be empty");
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
  if (opts.budget !== undefined && (!Number.isInteger(opts.budget) || opts.budget < 0)) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--budget must be a non-negative integer",
    );
  }
  const effectiveBudget =
    opts.budget !== undefined && Number.isInteger(opts.budget) && opts.budget >= 0
      ? opts.budget
      : DEFAULT_CALLERS_BUDGET;
  const budgetSpecified = opts.budgetSpecified ?? opts.budget !== undefined;
  if (opts.context !== undefined) {
    if (!opts.usages) {
      return failure(
        fallbackWorkspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        "--context requires --usages on callers",
      );
    }
    if (!Number.isInteger(opts.context) || opts.context < MIN_CONTEXT_LINES || opts.context > MAX_CONTEXT_LINES) {
      return failure(
        fallbackWorkspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `--context must be an integer between ${MIN_CONTEXT_LINES} and ${MAX_CONTEXT_LINES}`,
      );
    }
  }

  let normalizedLang: string | undefined;
  if (opts.lang !== undefined) {
    normalizedLang = parseLanguageFlag(opts.lang);
    if (normalizedLang === undefined) {
      return failure(
        fallbackWorkspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `invalid --lang '${opts.lang}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
      );
    }
  }
  if (opts.root !== undefined) {
    const rootCheck = validateExplicitRoot(opts.root);
    if (!rootCheck.ok) {
      return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "not-found", rootCheck.message);
    }
    explicitRoot = rootCheck.canonical;
    fallbackWorkspaceRoot = explicitRoot;
  }
  const targetFileExists = (filePart: string): boolean => {
    const resolved = resolveTargetFilePath(filePart, cwdRoot, explicitRoot);
    try {
      return fs.statSync(resolved).isFile();
    } catch {
      return false;
    }
  };

  // Single-target mode: preserves existing single-object envelope byte-for-byte.
  if (targets.length === 1) {
    const rawTarget = targets[0];
    const classified = classifyTargetInput(rawTarget, targetFileExists);
    if (
      classified.kind === "bare-symbol" &&
      parseRustImplSpec(classified.symbolSpec) !== undefined &&
      parseRustTraitImplMemberSpec(classified.symbolSpec) === undefined
    ) {
      return failure(
        fallbackWorkspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `Rust impl-block target '${rawTarget}' is only supported in c80 body; callers requires a callable symbol`,
      );
    }
    if (classified.kind === "invalid") {
      return failure(
        fallbackWorkspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `invalid target '${rawTarget}'; expected <file>::<symbol>, <file>:<line>, or a bare symbol`,
      );
    }

    let workspaceRoot = fallbackWorkspaceRoot;
    let targetFile: string | undefined;
    let languageId: string | undefined;
    let projectRoot: string | undefined;
    let daemonParams: Record<string, unknown>;

    if (classified.kind === "file") {
      const parsed = classified.parsed;
      targetFile = resolveTargetFilePath(parsed.filePath, cwdRoot, explicitRoot);
      workspaceRoot = explicitRoot ?? repoRootFor(targetFile, cwdRoot);

      let stat: fs.Stats | undefined;
      try {
        stat = fs.statSync(targetFile);
      } catch {
        stat = undefined;
      }
      if (stat === undefined || !stat.isFile()) {
        return failure(workspaceRoot, started, opts.processStartMs, "not-found", `file not found: ${parsed.filePath}`);
      }

      languageId = languageForFile(targetFile);
      if (languageId === undefined || !CALLERS_LANGUAGES.has(languageId)) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "unsupported-language",
          `no callers extractor handles ${path.extname(targetFile) || "this file type"}`,
        );
      }
      if (
        parsed.kind === "symbol" &&
        languageId === "rust" &&
        parseRustImplSpec(parsed.symbolSpec) !== undefined &&
        parseRustTraitImplMemberSpec(parsed.symbolSpec) === undefined
      ) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "usage",
          `Rust impl-block target '${rawTarget}' is only supported in c80 body; callers requires a callable symbol`,
        );
      }

      projectRoot = canonicalRoot(
        projectRootForFile(targetFile, languageId) ??
          (isInsideWorkspace(targetFile, workspaceRoot) ? workspaceRoot : path.dirname(targetFile)),
      );

      const spec: CallableSpec =
        parsed.kind === "symbol"
          ? { kind: "symbol", symbolSpec: parsed.symbolSpec }
          : { kind: "line", line: parsed.line };

      daemonParams = {
        projectRoot,
        workspaceRoot,
        languageId,
        file: targetFile,
        target: spec,
        usages: opts.usages,
        ...(opts.context !== undefined ? { context: opts.context } : {}),
        reach: opts.reach,
        maxCallers: opts.maxCallers ?? DEFAULT_MAX_CALLERS,
        budget: effectiveBudget,
        noTests: opts.noTests === true,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      };
    } else {
      daemonParams = {
        bareSymbol: classified.symbolSpec,
        workspaceRoot,
        ...(normalizedLang !== undefined ? { languageId: normalizedLang } : {}),
        usages: opts.usages,
        ...(opts.context !== undefined ? { context: opts.context } : {}),
        reach: opts.reach,
        maxCallers: opts.maxCallers ?? DEFAULT_MAX_CALLERS,
        budget: effectiveBudget,
        noTests: opts.noTests === true,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      };
    }

    try {
      const reply = (await requestWithRetry(
        workspaceRoot,
        "callers",
        daemonParams,
        opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
      )) as
        | (CallersOutcomeData & { warnings?: string[] })
        | { status: "unsupported-language"; message: string; warnings?: string[] }
        | { warming: true; languageId?: string; projectRoot?: string };

      if ("warming" in reply) {
        const warmLang = reply.languageId ?? languageId ?? normalizedLang ?? "language";
        const warmRoot = reply.projectRoot ?? projectRoot ?? workspaceRoot;
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "warming",
          `the ${warmLang} extractor is still warming; retry, or allow --wait-ready`,
          { languageId: warmLang, projectRoot: warmRoot },
        );
      }

      const replyWarnings = Array.isArray(reply.warnings) ? reply.warnings : [];

      if (reply.status === "unsupported-language") {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "unsupported-language",
          reply.message,
          undefined,
          mergeWarnings(replyWarnings),
        );
      }

      const outcome = reply as CallersOutcomeData;
      if (outcome.status === "not-found") {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "not-found",
          outcome.message,
          undefined,
          mergeWarnings(
            languageId !== undefined && projectRoot !== undefined && targetFile !== undefined
              ? csharpWarningsFor(languageId, projectRoot, targetFile)
              : undefined,
            replyWarnings,
          ),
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
            ...(languageId !== undefined ? { languageId } : {}),
            ...(projectRoot !== undefined ? { projectRoot } : {}),
            ...(targetFile !== undefined ? { file: targetFile } : {}),
            candidates,
          },
          mergeWarnings(
            languageId !== undefined && projectRoot !== undefined && targetFile !== undefined
              ? csharpWarningsFor(languageId, projectRoot, targetFile)
              : undefined,
            replyWarnings,
          ),
        );
      }

      const result =
        effectiveBudget > 0
          ? applyCallersBudget(outcome.result, workspaceRoot, effectiveBudget, { budgetSpecified })
          : outcome.result;
      const resolvedFile = targetFile ?? result.file;
      const resolvedLang = languageId ?? result.languageId;
      const resolvedProjectRoot =
        projectRoot ??
        canonicalRoot(
          projectRootForFile(resolvedFile, resolvedLang) ??
            (isInsideWorkspace(resolvedFile, workspaceRoot) ? workspaceRoot : path.dirname(resolvedFile)),
        );
      const warnings = mergeWarnings(
        csharpWarningsFor(resolvedLang, resolvedProjectRoot, resolvedFile),
        inactiveFeatureWarningsFor(result.inactiveCfgCandidates, result.unverifiedReason),
        replyWarnings,
      );
      return {
        exitCode: EXIT_OK,
        text: formatCallersText(result, workspaceRoot),
        envelope: {
          ok: true,
          command: "callers",
          result,
          meta: {
            workspaceRoot,
            projectRoot: resolvedProjectRoot,
            languageId: resolvedLang,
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

  // Multi-target batch mode: isolate per-target errors and execute over one warm sync.
  const slots = new Array<BatchCallersItem>(targets.length);
  type BatchCallersPayload =
    | {
        index: number;
        targetRaw: string;
        file: string;
        languageId: string;
        projectRoot: string;
        target: CallableSpec;
      }
    | {
        index: number;
        targetRaw: string;
        bareSymbol: string;
        languageId?: string;
      };
  const daemonPayloads: BatchCallersPayload[] = [];

  let firstExistingFile: string | undefined;
  for (const rawTarget of targets) {
    const parsed = parseCallableTargetSpec(rawTarget);
    if (parsed === undefined) {
      continue;
    }
    const resolved = resolveTargetFilePath(parsed.filePath, cwdRoot, explicitRoot);
    try {
      if (fs.statSync(resolved).isFile()) {
        firstExistingFile = resolved;
        break;
      }
    } catch {
      // continue looking
    }
  }
  const workspaceRoot = explicitRoot ?? repoRootFor(firstExistingFile ?? cwdRoot, cwdRoot);

  for (let i = 0; i < targets.length; i++) {
    const rawTarget = targets[i];
    const classified = classifyTargetInput(rawTarget, targetFileExists);
    if (
      classified.kind === "bare-symbol" &&
      parseRustImplSpec(classified.symbolSpec) !== undefined &&
      parseRustTraitImplMemberSpec(classified.symbolSpec) === undefined
    ) {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: {
          code: "usage",
          message: `Rust impl-block target '${rawTarget}' is only supported in c80 body; callers requires a callable symbol`,
        },
      };
      continue;
    }
    if (classified.kind === "invalid") {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: {
          code: "usage",
          message: `invalid target '${rawTarget}'; expected <file>::<symbol>, <file>:<line>, or a bare symbol`,
        },
      };
      continue;
    }
    if (classified.kind === "bare-symbol") {
      daemonPayloads.push({
        index: i,
        targetRaw: rawTarget,
        bareSymbol: classified.symbolSpec,
        ...(normalizedLang !== undefined ? { languageId: normalizedLang } : {}),
      });
      continue;
    }
    const parsed = classified.parsed;
    const targetFile = resolveTargetFilePath(parsed.filePath, cwdRoot, explicitRoot);
    let isFile = false;
    try {
      isFile = fs.statSync(targetFile).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: { code: "not-found", message: `file not found: ${parsed.filePath}` },
      };
      continue;
    }
    const languageId = languageForFile(targetFile);
    if (languageId === undefined || !CALLERS_LANGUAGES.has(languageId)) {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: {
          code: "unsupported-language",
          message: `no callers extractor handles ${path.extname(targetFile) || "this file type"}`,
        },
      };
      continue;
    }
    if (
      parsed.kind === "symbol" &&
      languageId === "rust" &&
      parseRustImplSpec(parsed.symbolSpec) !== undefined &&
      parseRustTraitImplMemberSpec(parsed.symbolSpec) === undefined
    ) {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: {
          code: "usage",
          message: `Rust impl-block target '${rawTarget}' is only supported in c80 body; callers requires a callable symbol`,
        },
      };
      continue;
    }
    const projectRoot = canonicalRoot(
      projectRootForFile(targetFile, languageId) ??
        (isInsideWorkspace(targetFile, workspaceRoot) ? workspaceRoot : path.dirname(targetFile)),
    );
    const spec: CallableSpec =
      parsed.kind === "symbol"
        ? { kind: "symbol", symbolSpec: parsed.symbolSpec }
        : { kind: "line", line: parsed.line };
    daemonPayloads.push({
      index: i,
      targetRaw: rawTarget,
      file: targetFile,
      languageId,
      projectRoot,
      target: spec,
    });
  }

  if (daemonPayloads.length === 0) {
    const budgeted = applyBatchCallersBudget({
      items: slots,
      budget: effectiveBudget,
      workspaceRoot,
      budgetSpecified,
    });
    return buildBatchCallersOutcome({
      items: budgeted.items,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      truncated: budgeted.truncated,
      omittedCount: budgeted.omittedCount,
    });
  }

  try {
    const reply = (await requestWithRetry(
      workspaceRoot,
      "callersBatch",
      {
        workspaceRoot,
        items: daemonPayloads.map((p) =>
          "bareSymbol" in p
            ? {
                targetRaw: p.targetRaw,
                bareSymbol: p.bareSymbol,
                ...(p.languageId !== undefined ? { languageId: p.languageId } : {}),
              }
            : {
                targetRaw: p.targetRaw,
                file: p.file,
                languageId: p.languageId,
                projectRoot: p.projectRoot,
                target: p.target,
              },
        ),
        usages: opts.usages,
        ...(opts.context !== undefined ? { context: opts.context } : {}),
        reach: opts.reach,
        maxCallers: opts.maxCallers ?? DEFAULT_MAX_CALLERS,
        budget: effectiveBudget,
        noTests: opts.noTests === true,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as { items: DaemonCallersBatchItem[]; warnings?: string[] };

    const rawReplies = Array.isArray(reply?.items) ? reply.items : [];
    const ambiguousEntries: Array<{
      index: number;
      targetRaw: string;
      itemReply: Extract<DaemonCallersBatchItem, { status: "ambiguous" }>;
    }> = [];
    let okCount = 0;
    let overheadBytes = Math.max(0, slots.length - 1) * 5 + 1;
    for (const preSlot of slots) {
      if (preSlot !== undefined && !preSlot.ok) {
        const err = preSlot.error ?? { code: "internal", message: "callers failed" };
        overheadBytes += Buffer.byteLength(`${preSlot.target}: ${err.code}: ${err.message}`, "utf8");
      }
    }
    for (let j = 0; j < daemonPayloads.length; j++) {
      const payload = daemonPayloads[j];
      const itemReply = rawReplies[j];
      if (itemReply === undefined) {
        const mapped: BatchCallersItem = {
          target: payload.targetRaw,
          ok: false,
          error: { code: "daemon-error", message: "missing callers batch item response" },
        };
        slots[payload.index] = mapped;
        overheadBytes += Buffer.byteLength(`${mapped.target}: ${mapped.error!.code}: ${mapped.error!.message}`, "utf8");
      } else if (itemReply.status === "ambiguous") {
        const target = itemReply.target || payload.targetRaw;
        overheadBytes += Buffer.byteLength(`${target}: ambiguous-symbol: ${itemReply.message} ()`, "utf8");
        ambiguousEntries.push({ index: payload.index, targetRaw: payload.targetRaw, itemReply });
      } else {
        const mapped = mapDaemonCallersItem(itemReply, payload.targetRaw);
        slots[payload.index] = mapped;
        if (mapped.ok) {
          okCount += 1;
        } else {
          const err = mapped.error ?? { code: "internal", message: "callers failed" };
          overheadBytes += Buffer.byteLength(`${mapped.target}: ${err.code}: ${err.message}`, "utf8");
        }
      }
    }
    if (ambiguousEntries.length > 0) {
      const maxTotalBytes =
        effectiveBudget > 0
          ? !budgetSpecified || effectiveBudget <= DEFAULT_CALLERS_BUDGET
            ? Math.min(effectiveBudget * 4, AMBIGUOUS_BATCH_SHELL_SAFE_BYTES)
            : effectiveBudget * 4
          : undefined;
      const perItemSummaryMaxBytes = ambiguousSummaryMaxBytes(effectiveBudget, ambiguousEntries.length, {
        okCount,
        totalItems: slots.length,
        overheadBytes,
        ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      });
      for (const entry of ambiguousEntries) {
        slots[entry.index] = mapDaemonCallersItem(entry.itemReply, entry.targetRaw, perItemSummaryMaxBytes);
      }
    }

    const warningSet = new Set<string>();
    if (Array.isArray(reply?.warnings)) {
      for (const w of reply.warnings) {
        if (typeof w === "string" && w.length > 0) {
          warningSet.add(w);
        }
      }
    }
    for (const payload of daemonPayloads) {
      if ("file" in payload) {
        for (const w of csharpWarningsFor(payload.languageId, payload.projectRoot, payload.file)) {
          warningSet.add(w);
        }
      } else {
        const slot = slots[payload.index];
        if (slot?.ok && slot.result !== undefined) {
          const pRoot = canonicalRoot(
            projectRootForFile(slot.result.file, slot.result.languageId) ?? workspaceRoot,
          );
          for (const w of csharpWarningsFor(slot.result.languageId, pRoot, slot.result.file)) {
            warningSet.add(w);
          }
        }
      }
    }
    return finalizeBatchCallersOutcome({
      items: slots,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      effectiveBudget,
      budgetSpecified,
      baseWarnings: [...warningSet],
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
