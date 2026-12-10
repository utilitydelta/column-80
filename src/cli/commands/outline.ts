/**
 * `c80 outline <file...>` — compact structural file skeleton over warm LSP
 * `documentSymbols(uri)` + disk source lines.
 */
import * as fs from "fs";
import * as path from "path";
import { isInsideWorkspace } from "../callersCore";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languageForFile } from "../language";
import {
  DEFAULT_OUTLINE_BUDGET,
  DEFAULT_OUTLINE_DEPTH,
  formatOutlineCompactionFooter,
  renderOutlineSymbolLines,
  type OutlineOutcomeData,
  type OutlineResult,
} from "../outlineCore";
import { canonicalRoot, repoRootFor } from "../paths";
import { projectRootForFile } from "../projectPool";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import {
  EXIT_OK,
  EXIT_REFUSAL,
  type BatchOutlineItem,
  type BatchOutlineResult,
  type CliEnvelope,
  type CliErrorCode,
} from "../protocol";

export interface OutlineOptions {
  files: string[];
  exportedOnly: boolean;
  depth: number;
  budget: number;
  budgetSpecified?: boolean;
  depthSpecified?: boolean;
  root?: string;
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface OutlineOutcome {
  exitCode: number;
  envelope: CliEnvelope<OutlineResult | BatchOutlineResult>;
  text: string;
}

export type DaemonOutlineBatchItem =
  | { file: string; status: "ok"; result: OutlineResult }
  | { file: string; status: "not-found"; message: string }
  | { file: string; status: "unsupported-language"; message: string }
  | { file: string; status: "warming"; languageId?: string; projectRoot?: string; message: string }
  | { file: string; status: "error"; message: string; errorCode?: string };

const OUTLINE_LANGUAGES = new Set([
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

/** Format a single resolved `OutlineResult` into scannable text. */
export function formatOutlineText(result: OutlineResult, workspaceRoot: string): string {
  const header = `${displayPath(result.file, workspaceRoot)} (${result.languageId}, ${result.totalLines} lines)`;
  const lines = [header];
  for (const sym of result.symbols) {
    lines.push(...renderOutlineSymbolLines(sym, 1));
  }
  if (result.compaction !== undefined) {
    lines.push(formatOutlineCompactionFooter(result.compaction));
  }
  if (result.truncated && result.omittedCount > 0) {
    lines.push(`... (+${result.omittedCount} more symbols omitted by --budget)`);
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
): OutlineOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: `${code}: ${message}`,
    envelope: {
      ok: false,
      command: "outline",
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
 *  code (`0` if at least one file resolved, `2` if all failed). */
export function buildBatchOutlineOutcome(params: {
  items: readonly BatchOutlineItem[];
  workspaceRoot: string;
  started: number;
  processStartMs?: number;
  warnings?: string[];
}): OutlineOutcome {
  const { items, workspaceRoot, started, processStartMs, warnings } = params;
  const textSections = items.map((item) => {
    if (item.ok && item.result !== undefined) {
      return formatOutlineText(item.result, workspaceRoot);
    }
    const err = item.error ?? { code: "internal" as CliErrorCode, message: "outline failed" };
    return `${item.file}: ${err.code}: ${err.message}`;
  });

  const anyOk = items.some((item) => item.ok);
  const batchResult: BatchOutlineResult = { batch: true, results: [...items] };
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
        command: "outline",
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
      command: "outline",
      result: batchResult,
      error: {
        code: firstCode,
        message: `all ${items.length} outline queries failed`,
        details: batchResult,
      },
      meta,
    },
  };
}

function mapDaemonOutlineItem(raw: DaemonOutlineBatchItem, fallbackFile: string): BatchOutlineItem {
  const file = raw.file || fallbackFile;
  if (raw.status === "ok") {
    return { file, ok: true, result: raw.result };
  }
  if (raw.status === "not-found") {
    return { file, ok: false, error: { code: "not-found", message: raw.message } };
  }
  if (raw.status === "unsupported-language") {
    return { file, ok: false, error: { code: "unsupported-language", message: raw.message } };
  }
  if (raw.status === "warming") {
    return {
      file,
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
    file,
    ok: false,
    error: { code: missing ? "toolchain-missing" : "daemon-error", message: raw.message },
  };
}

export async function runOutline(opts: OutlineOptions): Promise<OutlineOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  const explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  const fallbackWorkspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

  if (!Array.isArray(opts.files) || opts.files.length === 0) {
    return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", "outline needs at least one file argument");
  }
  if (opts.files.some((f) => typeof f !== "string" || f.trim().length === 0)) {
    return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", "outline file path must not be empty");
  }
  if (!Number.isInteger(opts.depth) || opts.depth < 1) {
    return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", "--depth must be a positive integer");
  }
  if (!Number.isInteger(opts.budget) || opts.budget < 0) {
    return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", "--budget must be a non-negative integer");
  }

  // Single-file mode.
  if (opts.files.length === 1) {
    const rawFile = opts.files[0];
    const targetFile = resolveTargetFilePath(rawFile, cwdRoot, explicitRoot);
    const workspaceRoot = explicitRoot ?? repoRootFor(targetFile, cwdRoot);

    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(targetFile);
    } catch {
      stat = undefined;
    }
    if (stat === undefined || !stat.isFile()) {
      return failure(workspaceRoot, started, opts.processStartMs, "not-found", `file not found: ${rawFile}`);
    }

    const languageId = languageForFile(targetFile);
    if (languageId === undefined || !OUTLINE_LANGUAGES.has(languageId)) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no outline extractor handles ${path.extname(targetFile) || "this file type"}`,
      );
    }

    const projectRoot = canonicalRoot(
      projectRootForFile(targetFile, languageId) ??
        (isInsideWorkspace(targetFile, workspaceRoot) ? workspaceRoot : path.dirname(targetFile)),
    );

    try {
      await ensureDaemon(workspaceRoot);
      const reply = (await requestOnce(
        workspaceRoot,
        "outline",
        {
          projectRoot,
          languageId,
          file: targetFile,
          exportedOnly: opts.exportedOnly,
          depth: opts.depth ?? DEFAULT_OUTLINE_DEPTH,
          budget: opts.budget ?? DEFAULT_OUTLINE_BUDGET,
          ...(opts.budgetSpecified !== undefined ? { budgetSpecified: opts.budgetSpecified } : {}),
          ...(opts.depthSpecified !== undefined ? { depthSpecified: opts.depthSpecified } : {}),
          waitReadyMs: opts.waitReadyMs,
          noWait: opts.noWait,
        },
        opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
      )) as OutlineOutcomeData | { warming: true };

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

      const outcome = reply as OutlineOutcomeData;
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

      const result = outcome.result;
      return {
        exitCode: EXIT_OK,
        text: formatOutlineText(result, workspaceRoot),
        envelope: {
          ok: true,
          command: "outline",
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

  // Multi-file batch mode: isolate missing/unsupported files per item so one
  // bad entry never aborts remaining valid files.
  const slots = new Array<BatchOutlineItem>(opts.files.length);
  const daemonPayloads: Array<{
    index: number;
    rawFile: string;
    file: string;
    languageId: string;
    projectRoot: string;
  }> = [];

  let firstExistingFile: string | undefined;
  for (const rawFile of opts.files) {
    const resolved = resolveTargetFilePath(rawFile, cwdRoot, explicitRoot);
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

  for (let i = 0; i < opts.files.length; i++) {
    const rawFile = opts.files[i];
    const targetFile = resolveTargetFilePath(rawFile, cwdRoot, explicitRoot);
    let isFile = false;
    try {
      isFile = fs.statSync(targetFile).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      slots[i] = {
        file: rawFile,
        ok: false,
        error: { code: "not-found", message: `file not found: ${rawFile}` },
      };
      continue;
    }
    const languageId = languageForFile(targetFile);
    if (languageId === undefined || !OUTLINE_LANGUAGES.has(languageId)) {
      slots[i] = {
        file: rawFile,
        ok: false,
        error: {
          code: "unsupported-language",
          message: `no outline extractor handles ${path.extname(targetFile) || "this file type"}`,
        },
      };
      continue;
    }
    const projectRoot = canonicalRoot(
      projectRootForFile(targetFile, languageId) ??
        (isInsideWorkspace(targetFile, workspaceRoot) ? workspaceRoot : path.dirname(targetFile)),
    );
    daemonPayloads.push({
      index: i,
      rawFile,
      file: targetFile,
      languageId,
      projectRoot,
    });
  }

  if (daemonPayloads.length === 0) {
    return buildBatchOutlineOutcome({
      items: slots,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
    });
  }

  try {
    await ensureDaemon(workspaceRoot);
    let preErrorOverheadBytes = 0;
    for (const slot of slots) {
      if (slot !== undefined && !slot.ok) {
        const err = slot.error ?? { code: "internal" as CliErrorCode, message: "outline failed" };
        preErrorOverheadBytes += Buffer.byteLength(`${slot.file}: ${err.code}: ${err.message}`, "utf8");
      }
    }
    const reply = (await requestOnce(
      workspaceRoot,
      "outlineBatch",
      {
        items: daemonPayloads.map((p) => ({
          rawFile: p.rawFile,
          file: p.file,
          languageId: p.languageId,
          projectRoot: p.projectRoot,
        })),
        workspaceRoot,
        totalBatchItems: opts.files.length,
        extraOverheadBytes: preErrorOverheadBytes,
        exportedOnly: opts.exportedOnly,
        depth: opts.depth ?? DEFAULT_OUTLINE_DEPTH,
        budget: opts.budget ?? DEFAULT_OUTLINE_BUDGET,
        ...(opts.budgetSpecified !== undefined ? { budgetSpecified: opts.budgetSpecified } : {}),
        ...(opts.depthSpecified !== undefined ? { depthSpecified: opts.depthSpecified } : {}),
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as { items: DaemonOutlineBatchItem[] };

    const rawReplies = Array.isArray(reply?.items) ? reply.items : [];
    for (let j = 0; j < daemonPayloads.length; j++) {
      const payload = daemonPayloads[j];
      const itemReply = rawReplies[j];
      if (itemReply === undefined) {
        slots[payload.index] = {
          file: payload.rawFile,
          ok: false,
          error: { code: "daemon-error", message: "missing outline batch item response" },
        };
      } else {
        slots[payload.index] = mapDaemonOutlineItem(itemReply, payload.rawFile);
      }
    }

    const warningSet = new Set<string>();
    for (const payload of daemonPayloads) {
      for (const w of csharpWarningsFor(payload.languageId, payload.projectRoot, payload.file)) {
        warningSet.add(w);
      }
    }

    return buildBatchOutlineOutcome({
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
