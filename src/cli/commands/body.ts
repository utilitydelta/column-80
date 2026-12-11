/**
 * `c80 body <target...>` — surgical single- or multi-symbol source extraction
 * with 1-based line numbers, attached doc/attribute preservation, `--no-doc`,
 * and `--max-lines`.
 */
import * as fs from "fs";
import * as path from "path";
import {
  formatCandidateSummary,
  parseCallableTargetSpec,
  type AmbiguousCandidate,
  type CallableSpec,
} from "../addressing";
import {
  DEFAULT_BODY_BUDGET,
  DEFAULT_BODY_MAX_LINES,
  applyBatchBodyBudget,
  type BodyOutcomeData,
  type BodyResult,
} from "../bodyCore";
import { isInsideWorkspace } from "../callersCore";
import { ensureDaemon, requestOnce } from "../daemonClient";
import type { ImportsSlice } from "../importsSlice";
import { languageForFile } from "../language";
import { canonicalRoot, repoRootFor, resolveCommandFilePath } from "../paths";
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

function appendFormattedCodeLines(
  out: string[],
  text: string,
  startLine: number,
  endLine: number,
  raw: boolean,
): void {
  if (raw) {
    out.push(text);
    return;
  }
  const width = String(endLine).length;
  const srcLines = text.split("\n");
  for (let i = 0; i < srcLines.length; i++) {
    const ln = String(startLine + i).padStart(width, " ");
    const line = srcLines[i];
    out.push(line.length === 0 ? `${ln} |` : `${ln} | ${line}`);
  }
}

function appendImportsSection(out: string[], shownPath: string, imports: ImportsSlice, raw: boolean): void {
  out.push(`--- imports (${shownPath}:${imports.startLine}-${imports.endLine}) ---`);
  appendFormattedCodeLines(out, imports.text, imports.startLine, imports.endLine, raw);
}

/** Format a single resolved `BodyResult` with 1-based line numbers (or verbatim
 *  disk lines when `opts.raw` is true) for zero-re-read editing. */
export function formatBodyText(
  result: BodyResult,
  workspaceRoot: string,
  opts?: { raw?: boolean },
): string {
  const raw = opts?.raw === true;
  const shownPath = displayPath(result.file, workspaceRoot);
  const reexportSuffix =
    result.reexportedFrom !== undefined
      ? ` (re-exported from ${displayPath(result.reexportedFrom.file, workspaceRoot)}:${result.reexportedFrom.line})`
      : "";
  const hasMultiVariants =
    result.variants !== undefined &&
    (result.variants.length > 1 || (result.totalVariants !== undefined && result.totalVariants > 1));
  if (hasMultiVariants && result.variants !== undefined) {
    const totalVariantCount = result.totalVariants ?? result.variants.length;
    const out = [
      `${result.symbol} (${result.kind}, ${result.languageId}, ${totalVariantCount} #[cfg] variants) in ${shownPath}${reexportSuffix}`,
    ];
    if (result.imports !== undefined) {
      appendImportsSection(out, shownPath, result.imports, raw);
    }
    let anyVariantTruncated = false;
    for (const variant of result.variants) {
      out.push(`--- ${variant.cfg} (${shownPath}:${variant.startLine}-${variant.endLine}) ---`);
      appendFormattedCodeLines(out, variant.body, variant.startLine, variant.endLine, raw);
      if (variant.truncated) {
        anyVariantTruncated = true;
        const shown =
          (variant.symbolEndLine ?? variant.endLine) - (variant.symbolStartLine ?? variant.startLine) + 1;
        const byBudget = (variant.truncatedBy ?? result.truncatedBy) === "budget";
        if (byBudget) {
          out.push(
            shown < variant.totalSymbolLines
              ? `... (truncated by --budget: showing ${shown} of ${variant.totalSymbolLines} lines; re-run with --budget 0 for full body)`
              : "... (truncated by --budget; re-run with --budget 0 for full body)",
          );
        } else {
          out.push(
            `... (truncated: showing ${shown} of ${variant.totalSymbolLines} lines; re-run with --max-lines 0 for full body)`,
          );
        }
      }
    }
    const omittedVariants =
      result.totalVariants !== undefined ? Math.max(0, result.totalVariants - result.variants.length) : 0;
    if (omittedVariants > 0) {
      out.push(
        `... (+${omittedVariants} more #[cfg] ${omittedVariants === 1 ? "variant" : "variants"} omitted by --budget)`,
      );
    } else if (
      result.truncated &&
      result.truncatedBy === "budget" &&
      !anyVariantTruncated &&
      result.importsTruncated === true
    ) {
      out.push(
        result.imports === undefined
          ? "... (imports omitted by --budget; re-run with --budget 0 for full output)"
          : "... (imports truncated by --budget; re-run with --budget 0 for full output)",
      );
    }
    return out.join("\n");
  }

  const loc = `${shownPath}:${result.startLine}-${result.endLine}`;
  const out = [`${result.symbol} (${result.kind}, ${result.languageId}) in ${loc}${reexportSuffix}`];
  appendFormattedCodeLines(out, result.body, result.startLine, result.endLine, raw);
  if (result.truncated) {
    const shown =
      (result.symbolEndLine ?? result.endLine) - (result.symbolStartLine ?? result.startLine) + 1;
    if (result.truncatedBy === "budget") {
      if (shown < result.totalSymbolLines) {
        out.push(
          `... (truncated by --budget: showing ${shown} of ${result.totalSymbolLines} lines; re-run with --budget 0 for full body)`,
        );
      } else if (result.importsTruncated === true) {
        out.push(
          result.imports === undefined
            ? "... (imports omitted by --budget; re-run with --budget 0 for full output)"
            : "... (imports truncated by --budget; re-run with --budget 0 for full output)",
        );
      } else {
        out.push("... (truncated by --budget; re-run with --budget 0 for full body)");
      }
    } else {
      out.push(
        `... (truncated: showing ${shown} of ${result.totalSymbolLines} lines; re-run with --max-lines 0 for full body)`,
      );
    }
  }
  if (result.imports !== undefined) {
    appendImportsSection(out, shownPath, result.imports, raw);
  }
  return out.join("\n");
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
    ? `\n... (+${omittedCount} more ${omittedCount === 1 ? "target" : "targets"} omitted by --budget)`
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

function mapDaemonBodyItem(raw: DaemonBodyBatchItem, fallbackTarget: string): BatchBodyItem {
  const target = raw.target || fallbackTarget;
  if (raw.status === "ok") {
    return { target, ok: true, result: raw.result };
  }
  if (raw.status === "ambiguous") {
    const candidates = Array.isArray(raw.candidates) ? raw.candidates : [];
    const summary = formatCandidateSummary(candidates);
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
  const explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  const fallbackWorkspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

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
  const budget = opts.budget ?? DEFAULT_BODY_BUDGET;
  const context = opts.context ?? 0;
  const withImports = opts.withImports === true;
  const raw = opts.raw === true;

  // Single-target mode.
  if (opts.targets.length === 1) {
    const rawTarget = opts.targets[0];
    const parsed = parseCallableTargetSpec(rawTarget);
    if (parsed === undefined) {
      return failure(
        fallbackWorkspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `invalid target '${rawTarget}'; expected <file>::<symbol> or <file>:<line>`,
      );
    }

    const targetFile = resolveTargetFilePath(parsed.filePath, cwdRoot, explicitRoot);
    const workspaceRoot = explicitRoot ?? repoRootFor(targetFile, cwdRoot);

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
    if (languageId === undefined || !BODY_LANGUAGES.has(languageId)) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no body extractor handles ${path.extname(targetFile) || "this file type"}`,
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

    try {
      await ensureDaemon(workspaceRoot);
      const reply = (await requestOnce(
        workspaceRoot,
        "body",
        {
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
        },
        opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
      )) as BodyOutcomeData | { warming: true };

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

      const outcome = reply as BodyOutcomeData;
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
        const candidates = Array.isArray(outcome.candidates) ? outcome.candidates : [];
        const summary = formatCandidateSummary(candidates);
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
      return {
        exitCode: EXIT_OK,
        text: formatBodyText(result, workspaceRoot, { raw }),
        envelope: {
          ok: true,
          command: "body",
          result,
          meta: {
            workspaceRoot,
            projectRoot,
            languageId,
            ...(opts.processStartMs !== undefined ? { coldStartMs: Math.max(0, started - opts.processStartMs) } : {}),
            queryMs: Date.now() - started,
            warnings: csharpWarningsFor(languageId, projectRoot, targetFile),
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
  const daemonPayloads: Array<{
    index: number;
    targetRaw: string;
    file: string;
    languageId: string;
    projectRoot: string;
    target: CallableSpec;
  }> = [];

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
    const parsed = parseCallableTargetSpec(rawTarget);
    if (parsed === undefined) {
      slots[i] = {
        target: rawTarget,
        ok: false,
        error: {
          code: "usage",
          message: `invalid target '${rawTarget}'; expected <file>::<symbol> or <file>:<line>`,
        },
      };
      continue;
    }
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
    return buildBatchBodyOutcome({
      items: slots,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      raw,
    });
  }

  try {
    await ensureDaemon(workspaceRoot);
    const reply = (await requestOnce(
      workspaceRoot,
      "bodyBatch",
      {
        items: daemonPayloads.map((p) => ({
          targetRaw: p.targetRaw,
          file: p.file,
          languageId: p.languageId,
          projectRoot: p.projectRoot,
          target: p.target,
        })),
        noDoc: opts.noDoc,
        maxLines: opts.maxLines ?? DEFAULT_BODY_MAX_LINES,
        context,
        withImports,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as { items: DaemonBodyBatchItem[] };

    const rawReplies = Array.isArray(reply?.items) ? reply.items : [];
    for (let j = 0; j < daemonPayloads.length; j++) {
      const payload = daemonPayloads[j];
      const itemReply = rawReplies[j];
      if (itemReply === undefined) {
        slots[payload.index] = {
          target: payload.targetRaw,
          ok: false,
          error: { code: "daemon-error", message: "missing body batch item response" },
        };
      } else {
        slots[payload.index] = mapDaemonBodyItem(itemReply, payload.targetRaw);
      }
    }

    const warningSet = new Set<string>();
    for (const payload of daemonPayloads) {
      for (const w of csharpWarningsFor(payload.languageId, payload.projectRoot, payload.file)) {
        warningSet.add(w);
      }
    }

    const capped =
      budget > 0
        ? applyBatchBodyBudget(slots, budget, {
            measureItemChars: (item) => {
              const rendered =
                item.ok && item.result !== undefined
                  ? formatBodyText(item.result, workspaceRoot, { raw })
                  : `${item.target}: ${item.error?.code ?? "internal"}: ${item.error?.message ?? "body failed"}`;
              return Buffer.byteLength(rendered, "utf8");
            },
            separatorChars: Buffer.byteLength("\n---\n", "utf8"),
            footerReserveChars: 64,
            raw,
            headerPathFor: (file) => displayPath(file, workspaceRoot),
          })
        : { items: slots, truncated: false, omittedCount: 0 };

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
