/**
 * `c80 pack <target>` — one-shot budgeted semantic working set (`body` + mined
 * & deduped `shapes` + direct workspace `reach` + direct `callers` summary and
 * optional workspace-only `--usages`) in a single warm daemon request.
 */
import * as fs from "fs";
import * as path from "path";
import { formatCandidateSummary, parseCallableTargetSpec, type AmbiguousCandidate, type CallableSpec } from "../addressing";
import { isInsideWorkspace } from "../callersCore";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languageForFile } from "../language";
import {
  DEFAULT_PACK_BUDGET,
  DEFAULT_PACK_MAX_CALLERS,
  DEFAULT_PACK_MAX_LINES,
  DEFAULT_PACK_MAX_TYPES,
  type PackOutcomeData,
  type PackResult,
} from "../packCore";
import { canonicalRoot, repoRootFor, resolveCommandFilePath } from "../paths";
import { projectRootForFile } from "../projectPool";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { formatInactiveCfgCandidatesLines, inactiveFeatureWarningsFor } from "../rustFeatures";
import { EXIT_OK, EXIT_REFUSAL, type CliEnvelope, type CliErrorCode } from "../protocol";
import type { ShapeResult } from "../shapeCore";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "../verbatimWindows";
import { formatBodyText } from "./body";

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

function formatPackShape(shape: ShapeResult, workspaceRoot: string): string {
  const loc =
    shape.definedIn !== undefined
      ? shape.definedLine !== undefined
        ? `${displayPath(shape.definedIn, workspaceRoot)}:${shape.definedLine}`
        : displayPath(shape.definedIn, workspaceRoot)
      : "?";
  return [
    `${shape.typeName} (${shape.languageId}) in ${loc}`,
    ...(shape.importLine !== undefined ? [`import: ${shape.importLine}`] : []),
    shape.block.trimEnd(),
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

/** Format a resolved `PackResult` into section-delimited scannable text. */
export function formatPackText(result: PackResult, workspaceRoot: string): string {
  const sections: string[] = [];

  sections.push(`=== body ===\n${formatBodyText(result.body, workspaceRoot)}`);

  if (result.imports !== undefined) {
    sections.push(
      `--- imports (${displayPath(result.file, workspaceRoot)}:${result.imports.startLine}-${result.imports.endLine}) ---\n${result.imports.text}`,
    );
  }

  if (result.shapes !== undefined) {
    const body =
      result.shapes.length === 0
        ? "  (none)"
        : result.shapes.map((s) => formatPackShape(s, workspaceRoot)).join("\n\n");
    sections.push(`=== shapes ===\n${body}`);
  }

  if (result.reach !== undefined) {
    const body =
      result.reach.length === 0
        ? "  (none)"
        : result.reach
            .map((r) => `  ${displayPath(r.file, workspaceRoot)}:${r.line}  ${r.name}  | ${r.signature}`)
            .join("\n");
    sections.push(`=== reach ===\n${body}`);
  }

  if (result.callers !== undefined) {
    const c = result.callers;
    const lines: string[] = [];
    if (c.entries.length === 0 && c.provenZero) {
      lines.push("0 callers (provenZero)");
    } else if (c.entries.length === 0 && !c.truncated && c.blastCount === 0) {
      const baseReason = c.unverifiedReason ?? "unknown";
      const extraTestNote =
        c.filteredTestCount !== undefined && c.filteredTestCount > 0 && !baseReason.includes("--no-tests")
          ? `; ${c.filteredTestCount} ${c.filteredTestCount === 1 ? "test caller" : "test callers"} excluded by --no-tests`
          : "";
      lines.push(`0 callers (unverified: ${baseReason}${extraTestNote})`);
    } else {
      const unit = c.blastCount === 1 ? "caller" : "callers";
      const suffixParts: string[] = [];
      if (c.filteredTestCount !== undefined && c.filteredTestCount > 0) {
        const testUnit = c.filteredTestCount === 1 ? "test caller" : "test callers";
        suffixParts.push(`${c.filteredTestCount} ${testUnit} excluded by --no-tests`);
      }
      if (c.truncated) {
        suffixParts.push("truncated");
      }
      if (c.unverifiedReason !== undefined && c.unverifiedReason.length > 0) {
        suffixParts.push(`unverified: ${c.unverifiedReason}`);
      }
      const suffix = suffixParts.length > 0 ? ` (${suffixParts.join("; ")})` : "";
      lines.push(`${c.blastCount} ${unit}${suffix}`);
      for (const entry of c.entries) {
        const loc = `${displayPath(entry.file, workspaceRoot)}:${entry.line}`;
        lines.push(entry.snippet !== undefined ? `  ${loc}  ${entry.name}  | ${entry.snippet}` : `  ${loc}  ${entry.name}`);
      }
    }
    const inactiveLines = formatInactiveCfgCandidatesLines(c.inactiveCfgCandidates, workspaceRoot);
    if (inactiveLines.length > 0) {
      lines.push(...inactiveLines);
    }
    sections.push(`=== callers ===\n${lines.join("\n")}`);

    if (c.usages !== undefined) {
      const body =
        c.usages.length === 0
          ? "  (none)"
          : c.usages
              .map((u) => `${displayPath(u.file, workspaceRoot)}:${u.startLine}-${u.endLine}\n${u.text}`)
              .join("\n");
      sections.push(`=== usages ===\n${body}`);
    }
  }

  const budgetBase =
    result.budget.limitTokens === null
      ? `budget: ${result.budget.usedTokens} tokens (unlimited)`
      : `budget: ${result.budget.usedTokens}/${result.budget.limitTokens} tokens`;
  const droppedSuffix =
    result.budget.dropped.length > 0
      ? ` (dropped: ${result.budget.dropped
          .map((d) => (d.name !== undefined ? `${d.section}:${d.name}(${d.cause})` : `${d.section}(${d.cause})`))
          .join(", ")})`
      : "";
  sections.push(`${budgetBase}${droppedSuffix}`);

  return sections.join("\n\n");
}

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

  try {
    await ensureDaemon(workspaceRoot);
    const reply = (await requestOnce(
      workspaceRoot,
      "pack",
      {
        projectRoot,
        workspaceRoot,
        languageId,
        file: targetFile,
        target: spec,
        budget: opts.budget ?? DEFAULT_PACK_BUDGET,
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
