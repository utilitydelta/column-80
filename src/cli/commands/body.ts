/**
 * `c80 body <target...>` — surgical single- or multi-symbol source extraction
 * with 1-based line numbers, attached doc/attribute preservation, `--no-doc`,
 * and `--max-lines`.
 */
import * as fs from "fs";
import * as path from "path";
import {
  AMBIGUOUS_BATCH_SHELL_SAFE_BYTES,
  MIXED_BATCH_AMBIGUOUS_SUMMARY_MAX_BYTES,
  ambiguousSummaryMaxBytes,
  classifyTargetInput,
  formatCandidateSummary,
  parseCallableTargetSpec,
  type AmbiguousCandidate,
  type CallableSpec,
} from "../addressing";
import {
  DEFAULT_BODY_BUDGET,
  DEFAULT_BODY_MAX_LINES,
  MIXED_BATCH_FAILED_MAX_FRACTION,
  applyBatchBodyBudget,
  applyBodyBudget,
  deduplicateBatchBodyImports,
  formatBodyText,
  type BodyOutcomeData,
  type BodyResult,
} from "../bodyCore";
import { isInsideWorkspace } from "../callersCore";
import { requestWithRetry } from "../daemonClient";
import { languageForFile, parseLanguageFlag, VALID_LANGUAGE_FLAG_LIST } from "../language";
import { canonicalRoot, repoRootFor, resolveCommandFilePath, validateExplicitRoot } from "../paths";
import { projectRootForFile } from "../projectPool";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import {
  EXIT_OK,
  EXIT_REFUSAL,
  type BatchBodyItem,
  type BatchBodyResult,
  type CliEnvelope,
  type CliErrorCode,
} from "../protocol";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "../verbatimWindows";

export interface BodyOptions {
  targets: string[];
  noDoc: boolean;
  maxLines: number;
  context?: number;
  raw?: boolean;
  withImports?: boolean;
  /** Non-negative token budget cap (0 = unlimited, default 0). */
  budget?: number;
  lang?: string;
  root?: string;
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface BodyOutcome {
  exitCode: number;
  envelope: CliEnvelope<BodyResult | BatchBodyResult>;
  text: string;
}

export type DaemonBodyBatchItem =
  | { target: string; status: "ok"; result: BodyResult }
  | { target: string; status: "not-found"; message: string }
  | { target: string; status: "ambiguous"; candidates?: AmbiguousCandidate[]; message: string }
  | { target: string; status: "unsupported-language"; message: string }
  | { target: string; status: "warming"; languageId?: string; projectRoot?: string; message: string }
  | { target: string; status: "error"; message: string; errorCode?: string };

const BODY_LANGUAGES = new Set([
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
]);

function displayPath(absPath: string, workspaceRoot: string): string {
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

function resolveTargetFilePath(rawFile: string, cwd: string, explicitRoot?: string): string {
  return resolveCommandFilePath(rawFile, cwd, explicitRoot);
}

export { formatBodyText };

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
): BodyOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: `${code}: ${message}`,
    envelope: {
      ok: false,
      command: "body",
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
export function buildBatchBodyOutcome(params: {
  items: readonly BatchBodyItem[];
  workspaceRoot: string;
  started: number;
  processStartMs?: number;
  warnings?: string[];
  raw?: boolean;
  truncated?: boolean;
  omittedCount?: number;
}): BodyOutcome {
  const { items, workspaceRoot, started, processStartMs, warnings, raw, truncated, omittedCount } = params;
  const textSections = items.map((item) => {
    if (item.ok && item.result !== undefined) {
      return formatBodyText(item.result, workspaceRoot, { raw: raw === true });
    }
    const err = item.error ?? { code: "internal" as CliErrorCode, message: "body failed" };
    return `${item.target}: ${err.code}: ${err.message}`;
  });

  const anyOk = items.some((item) => item.ok);
  const hasOmitted = omittedCount !== undefined && omittedCount > 0;
  const batchResult: BatchBodyResult = {
    batch: true,
    results: [...items],
    ...(truncated === true ? { truncated: true } : {}),
    ...(hasOmitted ? { omittedCount } : {}),
  };
  const omittedFooter = hasOmitted
    ? `\n... (+${omittedCount} more ${omittedCount === 1 ? "target" : "targets"} omitted by --budget; split batch into fewer targets or narrow with --max-lines 80)`
    : "";
  const joinedText = `${textSections.join("\n---\n")}${omittedFooter}`;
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
        command: "body",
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
      command: "body",
      result: batchResult,
      error: {
        code: firstCode,
        message: `all ${items.length} body queries failed`,
        details: batchResult,
      },
      meta,
    },
  };
}

function mapDaemonBodyItem(
  raw: DaemonBodyBatchItem,
  fallbackTarget: string,
  summaryMaxBytes?: number,
): BatchBodyItem {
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

export async function runBody(opts: BodyOptions): Promise<BodyOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  let explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  let fallbackWorkspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

  if (!Array.isArray(opts.targets) || opts.targets.length === 0) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "body needs at least one target (<file>::<symbol> or <file>:<line>)",
    );
  }
  if (opts.targets.some((t) => typeof t !== "string" || t.trim().length === 0)) {
    return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", "body target must not be empty");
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
  if (opts.budget !== undefined && (!Number.isInteger(opts.budget) || opts.budget < 0)) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      "--budget must be a non-negative integer",
    );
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
  const budget = opts.budget ?? DEFAULT_BODY_BUDGET;
  const context = opts.context ?? 0;
  const withImports = opts.withImports === true;
  const raw = opts.raw === true;
  const targetFileExists = (filePart: string): boolean => {
    const resolved = resolveTargetFilePath(filePart, cwdRoot, explicitRoot);
    try {
      return fs.statSync(resolved).isFile();
    } catch {
      return false;
    }
  };

  // Single-target mode.
  if (opts.targets.length === 1) {
    const rawTarget = opts.targets[0];
    const classified = classifyTargetInput(rawTarget, targetFileExists);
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
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return failure(
            workspaceRoot,
            started,
            opts.processStartMs,
            "daemon-error",
            `read failed (${code ?? "IO"}): ${parsed.filePath}`,
          );
        }
        stat = undefined;
      }
      if (stat === undefined || !stat.isFile()) {
        return failure(workspaceRoot, started, opts.processStartMs, "not-found", `file not found: ${parsed.filePath}`);
      }

      languageId = languageForFile(targetFile);
      if (languageId === undefined || !BODY_LANGUAGES.has(languageId)) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "unsupported-language",
          `no body extractor handles ${path.extname(targetFile) || "this file type"}`,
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
        noDoc: opts.noDoc,
        maxLines: opts.maxLines ?? DEFAULT_BODY_MAX_LINES,
        context,
        withImports,
        budget,
        raw,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      };
    } else {
      daemonParams = {
        bareSymbol: classified.symbolSpec,
        workspaceRoot,
        ...(normalizedLang !== undefined ? { languageId: normalizedLang } : {}),
        noDoc: opts.noDoc,
        maxLines: opts.maxLines ?? DEFAULT_BODY_MAX_LINES,
        context,
        withImports,
        budget,
        raw,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      };
    }

    try {
      const reply = (await requestWithRetry(
        workspaceRoot,
        "body",
        daemonParams,
        opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
      )) as
        | (BodyOutcomeData & { warnings?: string[] })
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

      const outcome = reply as BodyOutcomeData;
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
        const candidates = Array.isArray(outcome.candidates) ? outcome.candidates : [];
        const summary = formatCandidateSummary(candidates, ambiguousSummaryMaxBytes(budget));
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
      return {
        exitCode: EXIT_OK,
        text: formatBodyText(result, workspaceRoot, { raw }),
        envelope: {
          ok: true,
          command: "body",
          result,
          meta: {
            workspaceRoot,
            projectRoot: resolvedProjectRoot,
            languageId: resolvedLang,
            ...(opts.processStartMs !== undefined ? { coldStartMs: Math.max(0, started - opts.processStartMs) } : {}),
            queryMs: Date.now() - started,
            warnings: mergeWarnings(csharpWarningsFor(resolvedLang, resolvedProjectRoot, resolvedFile), replyWarnings),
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

  // Multi-target batch mode: isolate invalid/missing/unsupported/ambiguous
  // items per target so remaining valid targets still resolve.
  const slots = new Array<BatchBodyItem>(opts.targets.length);
  type BatchBodyPayload =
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
  const daemonPayloads: BatchBodyPayload[] = [];
  const anchorLineByIndex = new Map<number, number>();

  let firstExistingFile: string | undefined;
  for (const rawTarget of opts.targets) {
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

  for (let i = 0; i < opts.targets.length; i++) {
    const rawTarget = opts.targets[i];
    const classified = classifyTargetInput(rawTarget, targetFileExists);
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
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(targetFile);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        slots[i] = {
          target: rawTarget,
          ok: false,
          error: { code: "daemon-error", message: `read failed (${code ?? "IO"}): ${parsed.filePath}` },
        };
        continue;
      }
      stat = undefined;
    }
    if (stat === undefined || !stat.isFile()) {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: { code: "not-found", message: `file not found: ${parsed.filePath}` },
      };
      continue;
    }
    const languageId = languageForFile(targetFile);
    if (languageId === undefined || !BODY_LANGUAGES.has(languageId)) {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: {
          code: "unsupported-language",
          message: `no body extractor handles ${path.extname(targetFile) || "this file type"}`,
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
    if (parsed.kind === "line") {
      anchorLineByIndex.set(i, parsed.line);
    }
    daemonPayloads.push({
      index: i,
      targetRaw: rawTarget,
      file: targetFile,
      languageId,
      projectRoot,
      target: spec,
    });
  }

  const BATCH_SEPARATOR_BYTES = Buffer.byteLength("\n---\n", "utf8");
  const BATCH_FOOTER_RESERVE_BYTES = 136;
  const measureBatchItemBytes = (item: BatchBodyItem): number => {
    const rendered =
      item.ok && item.result !== undefined
        ? formatBodyText(item.result, workspaceRoot, { raw })
        : `${item.target}: ${item.error?.code ?? "internal"}: ${item.error?.message ?? "body failed"}`;
    return Buffer.byteLength(rendered, "utf8");
  };

  const effectiveAnchorLineFor = (idx: number, item: BatchBodyItem): number | undefined =>
    anchorLineByIndex.get(idx) ??
    (item.ok && item.result?.macroGenerated !== undefined ? item.result.defLine : undefined);

  const capBatchBodySlots = (batchItems: readonly BatchBodyItem[]) =>
    budget > 0
      ? applyBatchBodyBudget(batchItems, budget, {
          measureItemChars: measureBatchItemBytes,
          separatorChars: BATCH_SEPARATOR_BYTES,
          footerReserveChars: BATCH_FOOTER_RESERVE_BYTES,
          raw,
          headerPathFor: (file) => displayPath(file, workspaceRoot),
          anchorLineFor: (item) => {
            const idx = batchItems.indexOf(item);
            return idx >= 0 ? effectiveAnchorLineFor(idx, item) : undefined;
          },
          anchorContext: context,
        })
      : { items: [...batchItems], truncated: false, omittedCount: 0 };

  if (daemonPayloads.length === 0) {
    const capped = capBatchBodySlots(slots);
    return buildBatchBodyOutcome({
      items: capped.items,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      raw,
      truncated: capped.truncated,
      omittedCount: capped.omittedCount,
    });
  }

  try {
    const reply = (await requestWithRetry(
      workspaceRoot,
      "bodyBatch",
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
        noDoc: opts.noDoc,
        maxLines: opts.maxLines ?? DEFAULT_BODY_MAX_LINES,
        context,
        withImports,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as { items: DaemonBodyBatchItem[]; warnings?: string[] };

    const rawReplies = Array.isArray(reply?.items) ? reply.items : [];
    const ambiguousEntries: Array<{
      index: number;
      targetRaw: string;
      itemReply: Extract<DaemonBodyBatchItem, { status: "ambiguous" }>;
    }> = [];
    let nonOkErrorBytes = 0;
    for (const preSlot of slots) {
      if (preSlot !== undefined && !preSlot.ok) {
        const err = preSlot.error ?? { code: "internal", message: "body failed" };
        nonOkErrorBytes += Buffer.byteLength(`${preSlot.target}: ${err.code}: ${err.message}`, "utf8");
      }
    }
    for (let j = 0; j < daemonPayloads.length; j++) {
      const payload = daemonPayloads[j];
      const itemReply = rawReplies[j];
      if (itemReply === undefined) {
        const mapped: BatchBodyItem = {
          target: payload.targetRaw,
          ok: false,
          error: { code: "daemon-error", message: "missing body batch item response" },
        };
        slots[payload.index] = mapped;
        nonOkErrorBytes += Buffer.byteLength(
          `${mapped.target}: ${mapped.error!.code}: ${mapped.error!.message}`,
          "utf8",
        );
      } else if (itemReply.status === "ambiguous") {
        const target = itemReply.target || payload.targetRaw;
        nonOkErrorBytes += Buffer.byteLength(`${target}: ambiguous-symbol: ${itemReply.message} ()`, "utf8");
        ambiguousEntries.push({ index: payload.index, targetRaw: payload.targetRaw, itemReply });
      } else {
        const mapped = mapDaemonBodyItem(itemReply, payload.targetRaw);
        slots[payload.index] = mapped;
        if (!mapped.ok) {
          const err = mapped.error ?? { code: "internal", message: "body failed" };
          nonOkErrorBytes += Buffer.byteLength(`${mapped.target}: ${err.code}: ${err.message}`, "utf8");
        }
      }
    }

    // Deduplicate per-file `--with-imports` BEFORE sizing ambiguous summaries
    // so mixed-batch headroom reflects exact post-dedup resolved bytes.
    const preparedSlots = withImports ? deduplicateBatchBodyImports(slots) : slots;
    if (ambiguousEntries.length > 0) {
      const okIndices: number[] = [];
      for (let i = 0; i < preparedSlots.length; i++) {
        const slot = preparedSlots[i];
        if (slot !== undefined && slot.ok && slot.result !== undefined) {
          okIndices.push(i);
        }
      }

      // Simulate `applyBatchBodyBudget`'s `okIndices` admission so mixed batches
      // reserve exact admitted `ok` bytes (without starving ambiguous summaries
      // on un-admitted trailing `ok` items, and without over-sizing past real
      // remaining headroom).
      const nonOkCount = preparedSlots.length - okIndices.length;
      let admittedOkBytes = 0;
      let admittedOkCount = 0;
      let cappedFirstOk = false;
      if (budget > 0 && okIndices.length > 0) {
        const maxChars = budget * 4;
        const maxFailedShare = Math.floor(maxChars * MIXED_BATCH_FAILED_MAX_FRACTION);
        const desiredFailedBytes =
          nonOkCount > 0
            ? nonOkCount * BATCH_SEPARATOR_BYTES +
              nonOkErrorBytes +
              (ambiguousEntries.length > 0 ? MIXED_BATCH_AMBIGUOUS_SUMMARY_MAX_BYTES : 0)
            : 0;
        for (const idx of okIndices) {
          const item = preparedSlots[idx]!;
          const cost = measureBatchItemBytes(item);
          const sepCost = admittedOkCount > 0 ? BATCH_SEPARATOR_BYTES : 0;
          const reserve = admittedOkCount + 1 < preparedSlots.length ? BATCH_FOOTER_RESERVE_BYTES : 0;
          if (admittedOkBytes + sepCost + cost + reserve <= maxChars) {
            admittedOkBytes += sepCost + cost;
            admittedOkCount += 1;
            continue;
          }
          if (admittedOkCount === 0) {
            cappedFirstOk = true;
            const simFailedReserve = Math.min(maxFailedShare, desiredFailedBytes);
            const willOmitAny = okIndices.length > 1 || desiredFailedBytes > maxFailedShare;
            const okFooterReserve = willOmitAny ? BATCH_FOOTER_RESERVE_BYTES : 0;
            const availBytes = Math.max(4, maxChars - admittedOkBytes - sepCost - simFailedReserve - okFooterReserve);
            const availTokens = Math.max(1, Math.floor(availBytes / 4));
            const res = item.result!;
            const capped = applyBodyBudget(res, availTokens, {
              raw,
              headerPath: displayPath(res.file, workspaceRoot),
              reexportPath: res.reexportedFrom ? displayPath(res.reexportedFrom.file, workspaceRoot) : undefined,
              anchorLine: effectiveAnchorLineFor(idx, item),
              anchorContext: context,
            });
            admittedOkBytes += sepCost + measureBatchItemBytes({ ...item, result: capped });
            admittedOkCount += 1;
          }
          break;
        }
      } else {
        admittedOkCount = okIndices.length;
      }

      const nonOkSepBytes =
        admittedOkCount > 0
          ? nonOkCount * BATCH_SEPARATOR_BYTES
          : Math.max(0, nonOkCount - 1) * BATCH_SEPARATOR_BYTES;
      const omittedOkFooterBytes =
        budget > 0 && admittedOkCount < okIndices.length ? BATCH_FOOTER_RESERVE_BYTES : 0;
      const overheadBytes = admittedOkBytes + nonOkSepBytes + omittedOkFooterBytes + nonOkErrorBytes + 1;

      let maxTotalBytes =
        budget > 0
          ? budget <= DEFAULT_BODY_BUDGET
            ? Math.min(budget * 4, AMBIGUOUS_BATCH_SHELL_SAFE_BYTES)
            : budget * 4
          : undefined;
      if (budget > 0 && cappedFirstOk && maxTotalBytes !== undefined) {
        const maxFailedShare = Math.floor(budget * 4 * MIXED_BATCH_FAILED_MAX_FRACTION);
        maxTotalBytes = Math.min(maxTotalBytes, admittedOkBytes + maxFailedShare + omittedOkFooterBytes + 1);
      }
      const perItemSummaryMaxBytes = ambiguousSummaryMaxBytes(budget, ambiguousEntries.length, {
        okCount: admittedOkCount,
        totalItems: preparedSlots.length,
        overheadBytes,
        ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}),
      });
      for (const entry of ambiguousEntries) {
        preparedSlots[entry.index] = mapDaemonBodyItem(entry.itemReply, entry.targetRaw, perItemSummaryMaxBytes);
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
        const slot = preparedSlots[payload.index];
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

    const capped = capBatchBodySlots(preparedSlots);

    return buildBatchBodyOutcome({
      items: capped.items,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      warnings: [...warningSet],
      raw,
      truncated: capped.truncated,
      omittedCount: capped.omittedCount,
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
