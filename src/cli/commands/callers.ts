/**
 * `c80 callers <target>` — headless call hierarchy, blast count, workspace-only
 * usage windows (`--usages`), and opt-in callee reach (`--reach`).
 */
import * as fs from "fs";
import * as path from "path";
import { formatCandidateSummary, parseCallableTargetSpec, type AmbiguousCandidate } from "../addressing";
import {
  DEFAULT_MAX_CALLERS,
  isInsideWorkspace,
  type CallersOutcomeData,
  type CallersResult,
} from "../callersCore";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languageForFile } from "../language";
import { canonicalRoot, repoRootFor } from "../paths";
import { projectRootForFile } from "../projectPool";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { EXIT_OK, EXIT_REFUSAL, type CliEnvelope, type CliErrorCode } from "../protocol";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "../verbatimWindows";

export interface CallersOptions {
  target: string;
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
  envelope: CliEnvelope<CallersResult>;
  text: string;
}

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

export async function runCallers(opts: CallersOptions): Promise<CallersOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  const explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  const fallbackWorkspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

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

  const spec =
    parsed.kind === "symbol"
      ? { kind: "symbol" as const, symbolSpec: parsed.symbolSpec }
      : { kind: "line" as const, line: parsed.line };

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
