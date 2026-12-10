/**
 * `c80 refs <target>` — workspace symbol, field, enum variant, constant, type,
 * and callable references with verbatim disk-indented context windows,
 * production-first sorting, `--no-tests`, shell-safe budgeting, and strict
 * `provenZero` honesty.
 */
import * as fs from "fs";
import * as path from "path";
import { formatCandidateSummary, parseCallableTargetSpec, type AmbiguousCandidate } from "../addressing";
import { isInsideWorkspace } from "../callersCore";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languageForFile } from "../language";
import { canonicalRoot, repoRootFor } from "../paths";
import { projectRootForFile } from "../projectPool";
import { EXIT_OK, EXIT_REFUSAL, type CliEnvelope, type CliErrorCode } from "../protocol";
import {
  DEFAULT_REFS_BUDGET,
  DEFAULT_REFS_CONTEXT,
  DEFAULT_REFS_MAX,
  type RefsOutcomeData,
  type RefsResult,
} from "../refsCore";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "../verbatimWindows";

export interface RefsOptions {
  target: string;
  noTests: boolean;
  context: number;
  maxRefs: number;
  budget: number;
  root?: string;
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface RefsOutcome {
  exitCode: number;
  envelope: CliEnvelope<RefsResult>;
  text: string;
}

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

/** Format a resolved `RefsResult` into compact direct-to-edit text with
 *  verbatim disk-indented context windows. */
export function formatRefsText(result: RefsResult, workspaceRoot: string): string {
  const lines: string[] = [];
  const targetLoc = `${displayPath(result.file, workspaceRoot)}:${result.line}`;
  lines.push(`${result.symbol} (${result.kind}, ${result.languageId}) in ${targetLoc}`);

  if (result.totalWorkspaceRefs === 0 && result.provenZero) {
    lines.push("0 refs (provenZero)");
  } else if (result.totalWorkspaceRefs === 0) {
    const baseReason = result.unverifiedReason ?? "unknown";
    const extraTestNote =
      result.filteredTestCount !== undefined &&
      result.filteredTestCount > 0 &&
      !baseReason.includes("--no-tests")
        ? `; ${result.filteredTestCount} ${result.filteredTestCount === 1 ? "test ref" : "test refs"} excluded by --no-tests`
        : "";
    lines.push(`0 refs (unverified: ${baseReason}${extraTestNote})`);
  } else {
    const unit = result.totalWorkspaceRefs === 1 && result.shownRefs === 1 ? "ref" : "refs";
    const countLabel =
      result.shownRefs === result.totalWorkspaceRefs
        ? String(result.totalWorkspaceRefs)
        : `${result.shownRefs}/${result.totalWorkspaceRefs}`;
    const suffixParts: string[] = [];
    if (result.filteredTestCount !== undefined && result.filteredTestCount > 0) {
      const testUnit = result.filteredTestCount === 1 ? "test ref" : "test refs";
      suffixParts.push(`${result.filteredTestCount} ${testUnit} excluded by --no-tests`);
    }
    if (result.truncated) {
      suffixParts.push("truncated");
    }
    if (result.unverifiedReason !== undefined && result.unverifiedReason.length > 0) {
      suffixParts.push(`unverified: ${result.unverifiedReason}`);
    }
    const suffix = suffixParts.length > 0 ? ` (${suffixParts.join("; ")})` : "";
    lines.push(`${countLabel} ${unit}${suffix}`);

    for (const w of result.windows) {
      lines.push(`${displayPath(w.file, workspaceRoot)}:${w.startLine}-${w.endLine}`);
      lines.push(w.text);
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

function resolveTargetFilePath(rawFile: string, cwd: string, explicitRoot?: string): string {
  if (path.isAbsolute(rawFile)) {
    return canonicalRoot(rawFile);
  }
  const fromCwd = path.resolve(cwd, rawFile);
  if (fs.existsSync(fromCwd) || explicitRoot === undefined) {
    return canonicalRoot(fromCwd);
  }
  const fromRoot = path.resolve(explicitRoot, rawFile);
  return canonicalRoot(fs.existsSync(fromRoot) ? fromRoot : fromCwd);
}

export async function runRefs(opts: RefsOptions): Promise<RefsOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  const explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  const fallbackWorkspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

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

  const parsed = parseCallableTargetSpec(opts.target);
  if (parsed === undefined) {
    return failure(
      fallbackWorkspaceRoot,
      started,
      opts.processStartMs,
      "usage",
      `invalid target '${opts.target}'; expected <file>::<symbol>, <file>::<Type>::<member>, <file>::<Type>.<member>, or <file>:<line>`,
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
  if (languageId === undefined || !REFS_LANGUAGES.has(languageId)) {
    return failure(
      workspaceRoot,
      started,
      opts.processStartMs,
      "unsupported-language",
      `no refs extractor handles ${path.extname(targetFile) || "this file type"}`,
    );
  }

  const projectRoot = canonicalRoot(
    projectRootForFile(targetFile, languageId) ??
      (isInsideWorkspace(targetFile, workspaceRoot) ? workspaceRoot : path.dirname(targetFile)),
  );

  const spec =
    parsed.kind === "symbol"
      ? { kind: "symbol" as const, symbolSpec: parsed.symbolSpec }
      : { kind: "line" as const, line: parsed.line };

  try {
    await ensureDaemon(workspaceRoot);
    const reply = (await requestOnce(
      workspaceRoot,
      "refs",
      {
        projectRoot,
        workspaceRoot,
        languageId,
        file: targetFile,
        target: spec,
        noTests: opts.noTests === true,
        context: opts.context ?? DEFAULT_REFS_CONTEXT,
        maxRefs: opts.maxRefs ?? DEFAULT_REFS_MAX,
        budget: opts.budget ?? DEFAULT_REFS_BUDGET,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as RefsOutcomeData | { warming: true };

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

    const outcome = reply as RefsOutcomeData;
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
    return {
      exitCode: EXIT_OK,
      text: formatRefsText(result, workspaceRoot),
      envelope: {
        ok: true,
        command: "refs",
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
