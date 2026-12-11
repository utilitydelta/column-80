/**
 * `c80 callers <target...>` — headless call hierarchy, blast count, workspace-only
 * usage windows (`--usages`), opt-in callee reach (`--reach`), inactive Rust
 * `#[cfg(feature)]` candidate surfacing, and multi-target batching.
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
  DEFAULT_MAX_CALLERS,
  isInsideWorkspace,
  type CallersOutcomeData,
  type CallersResult,
} from "../callersCore";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languageForFile } from "../language";
import { canonicalRoot, repoRootFor, resolveCommandFilePath } from "../paths";
import { projectRootForFile } from "../projectPool";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { formatInactiveCfgCandidatesLines, inactiveFeatureWarningsFor } from "../rustFeatures";
import {
  EXIT_OK,
  EXIT_REFUSAL,
  type BatchCallersItem,
  type BatchCallersResult,
  type CliEnvelope,
  type CliErrorCode,
} from "../protocol";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "../verbatimWindows";

export interface CallersOptions {
  target?: string;
  targets?: string[];
  usages: boolean;
  context?: number;
  reach: boolean;
  maxCallers: number;
  noTests?: boolean;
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

/** Format a resolved `CallersResult` into compact scannable text. */
export function formatCallersText(result: CallersResult, workspaceRoot: string): string {
  const lines: string[] = [];
  const targetLoc = `${displayPath(result.file, workspaceRoot)}:${result.line}`;
  lines.push(`${result.symbol} (${result.languageId}) in ${targetLoc}`);

  if (result.callers.length === 0 && result.provenZero) {
    lines.push("0 callers (provenZero)");
  } else if (result.callers.length === 0) {
    const baseReason = result.unverifiedReason ?? "unknown";
    const extraTestNote =
      result.filteredTestCount !== undefined &&
      result.filteredTestCount > 0 &&
      !baseReason.includes("--no-tests")
        ? `; ${result.filteredTestCount} ${result.filteredTestCount === 1 ? "test caller" : "test callers"} excluded by --no-tests`
        : "";
    lines.push(`0 callers (unverified: ${baseReason}${extraTestNote})`);
  } else {
    const unit = result.blastCount === 1 ? "caller" : "callers";
    const suffixParts: string[] = [];
    if (result.filteredTestCount !== undefined && result.filteredTestCount > 0) {
      const testUnit = result.filteredTestCount === 1 ? "test caller" : "test callers";
      suffixParts.push(`${result.filteredTestCount} ${testUnit} excluded by --no-tests`);
    }
    if (result.truncated) {
      suffixParts.push("truncated");
    }
    if (result.unverifiedReason !== undefined && result.unverifiedReason.length > 0) {
      suffixParts.push(`unverified: ${result.unverifiedReason}`);
    }
    const suffix = suffixParts.length > 0 ? ` (${suffixParts.join("; ")})` : "";
    lines.push(`${result.blastCount} ${unit}${suffix}`);
    for (const c of result.callers) {
      const loc = `${displayPath(c.file, workspaceRoot)}:${c.line}`;
      const row = c.snippet !== undefined ? `  ${loc}  ${c.name}  | ${c.snippet}` : `  ${loc}  ${c.name}`;
      lines.push(row);
    }
  }

  const inactiveLines = formatInactiveCfgCandidatesLines(result.inactiveCfgCandidates, workspaceRoot);
  if (inactiveLines.length > 0) {
    lines.push(...inactiveLines);
  }

  if (result.usages !== undefined) {
    lines.push("--- usages ---");
    if (result.usages.length === 0) {
      lines.push("  (none)");
    } else {
      for (const u of result.usages) {
        lines.push(`${displayPath(u.file, workspaceRoot)}:${u.startLine}-${u.endLine}`);
        lines.push(u.text);
      }
    }
  }

  if (result.reach !== undefined) {
    lines.push("--- reach ---");
    if (result.reach.length === 0) {
      lines.push("  (none)");
    } else {
      for (const r of result.reach) {
        lines.push(`  ${displayPath(r.file, workspaceRoot)}:${r.line}  ${r.name}  | ${r.signature}`);
      }
    }
  }

  return lines.join("\n");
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
}): CallersOutcome {
  const { items, workspaceRoot, started, processStartMs, warnings } = params;
  const textSections = items.map((item) => {
    if (item.ok && item.result !== undefined) {
      return formatCallersText(item.result, workspaceRoot);
    }
    const err = item.error ?? { code: "internal" as CliErrorCode, message: "callers failed" };
    return `${item.target}: ${err.code}: ${err.message}`;
  });

  const anyOk = items.some((item) => item.ok);
  const batchResult: BatchCallersResult = { batch: true, results: [...items] };
  const meta = {
    workspaceRoot,
    ...(processStartMs !== undefined ? { coldStartMs: Math.max(0, started - processStartMs) } : {}),
    queryMs: Date.now() - started,
    warnings: warnings ?? [],
  };

  if (anyOk) {
    return {
      exitCode: EXIT_OK,
      text: textSections.join("\n---\n"),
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
    text: textSections.join("\n---\n"),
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

function mapDaemonCallersItem(raw: DaemonCallersBatchItem, fallbackTarget: string): BatchCallersItem {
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

function resolveTargetFilePath(rawFile: string, cwd: string, explicitRoot?: string): string {
  return resolveCommandFilePath(rawFile, cwd, explicitRoot);
}

export async function runCallers(opts: CallersOptions): Promise<CallersOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  const explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  const fallbackWorkspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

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

  // Single-target mode: preserves existing single-object envelope byte-for-byte.
  if (targets.length === 1) {
    const rawTarget = targets[0];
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
    if (languageId === undefined || !CALLERS_LANGUAGES.has(languageId)) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no callers extractor handles ${path.extname(targetFile) || "this file type"}`,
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
        "callers",
        {
          projectRoot,
          workspaceRoot,
          languageId,
          file: targetFile,
          target: spec,
          usages: opts.usages,
          ...(opts.context !== undefined ? { context: opts.context } : {}),
          reach: opts.reach,
          maxCallers: opts.maxCallers ?? DEFAULT_MAX_CALLERS,
          noTests: opts.noTests === true,
          waitReadyMs: opts.waitReadyMs,
          noWait: opts.noWait,
        },
        opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
      )) as CallersOutcomeData | { warming: true };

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

      const outcome = reply as CallersOutcomeData;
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
      const warnings = [
        ...csharpWarningsFor(languageId, projectRoot, targetFile),
        ...inactiveFeatureWarningsFor(result.inactiveCfgCandidates, result.unverifiedReason),
      ];
      return {
        exitCode: EXIT_OK,
        text: formatCallersText(result, workspaceRoot),
        envelope: {
          ok: true,
          command: "callers",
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

  // Multi-target batch mode: isolate per-target errors and execute over one warm sync.
  const slots = new Array<BatchCallersItem>(targets.length);
  const daemonPayloads: Array<{
    index: number;
    targetRaw: string;
    file: string;
    languageId: string;
    projectRoot: string;
    target: CallableSpec;
  }> = [];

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
    return buildBatchCallersOutcome({
      items: slots,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
    });
  }

  try {
    await ensureDaemon(workspaceRoot);
    const reply = (await requestOnce(
      workspaceRoot,
      "callersBatch",
      {
        workspaceRoot,
        items: daemonPayloads.map((p) => ({
          targetRaw: p.targetRaw,
          file: p.file,
          languageId: p.languageId,
          projectRoot: p.projectRoot,
          target: p.target,
        })),
        usages: opts.usages,
        ...(opts.context !== undefined ? { context: opts.context } : {}),
        reach: opts.reach,
        maxCallers: opts.maxCallers ?? DEFAULT_MAX_CALLERS,
        noTests: opts.noTests === true,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as { items: DaemonCallersBatchItem[] };

    const rawReplies = Array.isArray(reply?.items) ? reply.items : [];
    for (let j = 0; j < daemonPayloads.length; j++) {
      const payload = daemonPayloads[j];
      const itemReply = rawReplies[j];
      if (itemReply === undefined) {
        slots[payload.index] = {
          target: payload.targetRaw,
          ok: false,
          error: { code: "daemon-error", message: "missing callers batch item response" },
        };
      } else {
        slots[payload.index] = mapDaemonCallersItem(itemReply, payload.targetRaw);
      }
    }

    const warningSet = new Set<string>();
    for (const payload of daemonPayloads) {
      for (const w of csharpWarningsFor(payload.languageId, payload.projectRoot, payload.file)) {
        warningSet.add(w);
      }
    }
    for (const item of slots) {
      if (item.ok && item.result !== undefined) {
        for (const w of inactiveFeatureWarningsFor(item.result.inactiveCfgCandidates, item.result.unverifiedReason)) {
          warningSet.add(w);
        }
      }
    }

    return buildBatchCallersOutcome({
      items: slots,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      warnings: [...warningSet],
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
