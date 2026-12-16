/**
 * `c80 refs <target...>` — workspace symbol, field, enum variant, constant, type,
 * and callable references with verbatim disk-indented context windows,
 * production-first sorting, `--no-tests`, shell-safe budgeting, inactive Rust
 * `#[cfg(feature)]` candidate surfacing, multi-target batching, and strict
 * `provenZero` honesty.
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
import { isInsideWorkspace } from "../callersCore";
import { requestWithRetry } from "../daemonClient";
import { languageForFile, parseLanguageFlag, VALID_LANGUAGE_FLAG_LIST } from "../language";
import { canonicalRoot, repoRootFor, resolveCommandFilePath, validateExplicitRoot } from "../paths";
import { projectRootForFile } from "../projectPool";
import {
  EXIT_OK,
  EXIT_REFUSAL,
  type BatchRefsItem,
  type BatchRefsResult,
  type CliEnvelope,
  type CliErrorCode,
} from "../protocol";
import {
  applyBatchRefsBudget,
  DEFAULT_REFS_BUDGET,
  DEFAULT_REFS_CONTEXT,
  DEFAULT_REFS_MAX,
  formatBatchRefsOmittedFooter,
  formatRefsResultText,
  type RefsOutcomeData,
  type RefsResult,
} from "../refsCore";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { inactiveFeatureWarningsFor } from "../rustFeatures";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "../verbatimWindows";

export interface RefsOptions {
  target?: string;
  targets?: string[];
  noTests: boolean;
  noDef?: boolean;
  context: number;
  maxRefs: number;
  budget: number;
  lang?: string;
  root?: string;
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface RefsOutcome {
  exitCode: number;
  envelope: CliEnvelope<RefsResult | BatchRefsResult>;
  text: string;
}

export type DaemonRefsBatchItem =
  | { target: string; status: "ok"; result: RefsResult }
  | { target: string; status: "not-found"; message: string }
  | { target: string; status: "ambiguous"; candidates?: AmbiguousCandidate[]; message: string }
  | { target: string; status: "unsupported-language"; message: string }
  | { target: string; status: "warming"; languageId?: string; projectRoot?: string; message: string }
  | { target: string; status: "error"; message: string; errorCode?: string };

const REFS_LANGUAGES = new Set([
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
]);

/** Format a resolved `RefsResult` into compact direct-to-edit text with
 *  verbatim disk-indented context windows. */
export function formatRefsText(result: RefsResult, workspaceRoot: string): string {
  return formatRefsResultText(result, workspaceRoot);
}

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
): RefsOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: `${code}: ${message}`,
    envelope: {
      ok: false,
      command: "refs",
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
export function buildBatchRefsOutcome(params: {
  items: readonly BatchRefsItem[];
  workspaceRoot: string;
  started: number;
  processStartMs?: number;
  warnings?: string[];
  truncated?: boolean;
  omittedCount?: number;
}): RefsOutcome {
  const { items, workspaceRoot, started, processStartMs, warnings, truncated, omittedCount } = params;
  const textSections = items.map((item) => {
    if (item.ok && item.result !== undefined) {
      return formatRefsText(item.result, workspaceRoot);
    }
    const err = item.error ?? { code: "internal" as CliErrorCode, message: "refs failed" };
    return `${item.target}: ${err.code}: ${err.message}`;
  });

  const anyOk = items.some((item) => item.ok);
  const hasOmitted = omittedCount !== undefined && omittedCount > 0;
  const batchResult: BatchRefsResult = {
    batch: true,
    results: [...items],
    ...(truncated === true || hasOmitted ? { truncated: true } : {}),
    ...(hasOmitted ? { omittedCount } : {}),
  };
  const joinedText = `${textSections.join("\n---\n")}${hasOmitted ? formatBatchRefsOmittedFooter(omittedCount) : ""}`;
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
        command: "refs",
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
      command: "refs",
      result: batchResult,
      error: {
        code: firstCode,
        message: `all ${items.length} refs queries failed`,
        details: batchResult,
      },
      meta,
    },
  };
}

function mapDaemonRefsItem(
  raw: DaemonRefsBatchItem,
  fallbackTarget: string,
  summaryMaxBytes?: number,
): BatchRefsItem {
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

export async function runRefs(opts: RefsOptions): Promise<RefsOutcome> {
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
      "refs needs at least one target (<file>::<symbol>, <file>::<Type>::<member>, <file>::<Type>.<member>, or <file>:<line>)",
    );
  }
  if (targets.some((t) => typeof t !== "string" || t.trim().length === 0)) {
    return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", "refs target must not be empty");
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
  if (!Number.isInteger(opts.maxRefs) || opts.maxRefs < 1) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--max-refs must be a positive integer",
    );
  }
  if (!Number.isInteger(opts.budget) || opts.budget < 0) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--budget must be a non-negative integer",
    );
  }
  const effectiveBudget =
    Number.isInteger(opts.budget) && opts.budget >= 0 ? opts.budget : DEFAULT_REFS_BUDGET;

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
        `Rust impl-block target '${rawTarget}' is only supported in c80 body; refs requires a referenceable symbol`,
      );
    }
    if (classified.kind === "invalid") {
      return failure(
        fallbackWorkspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `invalid target '${rawTarget}'; expected <file>::<symbol>, <file>::<Type>::<member>, <file>::<Type>.<member>, <file>:<line>, or a bare symbol`,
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
      if (languageId === undefined || !REFS_LANGUAGES.has(languageId)) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "unsupported-language",
          `no refs extractor handles ${path.extname(targetFile) || "this file type"}`,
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
          `Rust impl-block target '${rawTarget}' is only supported in c80 body; refs requires a referenceable symbol`,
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
        noTests: opts.noTests === true,
        noDef: opts.noDef === true,
        context: opts.context ?? DEFAULT_REFS_CONTEXT,
        maxRefs: opts.maxRefs ?? DEFAULT_REFS_MAX,
        budget: opts.budget ?? DEFAULT_REFS_BUDGET,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      };
    } else {
      daemonParams = {
        bareSymbol: classified.symbolSpec,
        workspaceRoot,
        ...(normalizedLang !== undefined ? { languageId: normalizedLang } : {}),
        noTests: opts.noTests === true,
        noDef: opts.noDef === true,
        context: opts.context ?? DEFAULT_REFS_CONTEXT,
        maxRefs: opts.maxRefs ?? DEFAULT_REFS_MAX,
        budget: opts.budget ?? DEFAULT_REFS_BUDGET,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      };
    }

    try {
      const reply = (await requestWithRetry(
        workspaceRoot,
        "refs",
        daemonParams,
        opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
      )) as
        | (RefsOutcomeData & { warnings?: string[] })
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

      const outcome = reply as RefsOutcomeData;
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

      const result = outcome.result;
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
        text: formatRefsText(result, workspaceRoot),
        envelope: {
          ok: true,
          command: "refs",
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
  const slots = new Array<BatchRefsItem>(targets.length);
  type BatchRefsPayload =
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
  const daemonPayloads: BatchRefsPayload[] = [];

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
          message: `Rust impl-block target '${rawTarget}' is only supported in c80 body; refs requires a referenceable symbol`,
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
          message: `invalid target '${rawTarget}'; expected <file>::<symbol>, <file>::<Type>::<member>, <file>::<Type>.<member>, <file>:<line>, or a bare symbol`,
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
    if (languageId === undefined || !REFS_LANGUAGES.has(languageId)) {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: {
          code: "unsupported-language",
          message: `no refs extractor handles ${path.extname(targetFile) || "this file type"}`,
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
          message: `Rust impl-block target '${rawTarget}' is only supported in c80 body; refs requires a referenceable symbol`,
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
    const budgeted =
      effectiveBudget > 0
        ? applyBatchRefsBudget({ items: slots, budget: effectiveBudget, workspaceRoot })
        : { items: slots, truncated: false, omittedCount: 0 };
    return buildBatchRefsOutcome({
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
      "refsBatch",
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
        noTests: opts.noTests === true,
        noDef: opts.noDef === true,
        context: opts.context ?? DEFAULT_REFS_CONTEXT,
        maxRefs: opts.maxRefs ?? DEFAULT_REFS_MAX,
        budget: opts.budget ?? DEFAULT_REFS_BUDGET,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as { items: DaemonRefsBatchItem[]; warnings?: string[] };

    const rawReplies = Array.isArray(reply?.items) ? reply.items : [];
    const ambiguousEntries: Array<{
      index: number;
      targetRaw: string;
      itemReply: Extract<DaemonRefsBatchItem, { status: "ambiguous" }>;
    }> = [];
    let okCount = 0;
    let overheadBytes = Math.max(0, slots.length - 1) * 5 + 1;
    for (const preSlot of slots) {
      if (preSlot !== undefined && !preSlot.ok) {
        const err = preSlot.error ?? { code: "internal", message: "refs failed" };
        overheadBytes += Buffer.byteLength(`${preSlot.target}: ${err.code}: ${err.message}`, "utf8");
      }
    }
    for (let j = 0; j < daemonPayloads.length; j++) {
      const payload = daemonPayloads[j];
      const itemReply = rawReplies[j];
      if (itemReply === undefined) {
        const mapped: BatchRefsItem = {
          target: payload.targetRaw,
          ok: false,
          error: { code: "daemon-error", message: "missing refs batch item response" },
        };
        slots[payload.index] = mapped;
        overheadBytes += Buffer.byteLength(`${mapped.target}: ${mapped.error!.code}: ${mapped.error!.message}`, "utf8");
      } else if (itemReply.status === "ambiguous") {
        const target = itemReply.target || payload.targetRaw;
        overheadBytes += Buffer.byteLength(`${target}: ambiguous-symbol: ${itemReply.message} ()`, "utf8");
        ambiguousEntries.push({ index: payload.index, targetRaw: payload.targetRaw, itemReply });
      } else {
        const mapped = mapDaemonRefsItem(itemReply, payload.targetRaw);
        slots[payload.index] = mapped;
        if (mapped.ok) {
          okCount += 1;
        } else {
          const err = mapped.error ?? { code: "internal", message: "refs failed" };
          overheadBytes += Buffer.byteLength(`${mapped.target}: ${err.code}: ${err.message}`, "utf8");
        }
      }
    }
    if (ambiguousEntries.length > 0) {
      const maxTotalBytes =
        effectiveBudget > 0
          ? effectiveBudget <= DEFAULT_REFS_BUDGET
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
        slots[entry.index] = mapDaemonRefsItem(entry.itemReply, entry.targetRaw, perItemSummaryMaxBytes);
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
    for (const item of slots) {
      if (item.ok && item.result !== undefined) {
        for (const w of inactiveFeatureWarningsFor(item.result.inactiveCfgCandidates, item.result.unverifiedReason)) {
          warningSet.add(w);
        }
      }
    }

    const budgeted =
      effectiveBudget > 0
        ? applyBatchRefsBudget({ items: slots, budget: effectiveBudget, workspaceRoot })
        : { items: slots, truncated: false, omittedCount: 0 };

    return buildBatchRefsOutcome({
      items: budgeted.items,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      warnings: [...warningSet],
      truncated: budgeted.truncated,
      omittedCount: budgeted.omittedCount,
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
