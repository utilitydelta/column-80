/**
 * `c80 outline <file...>` — compact structural file skeleton over warm LSP
 * `documentSymbols(uri)` + disk source lines.
 */
import * as fs from "fs";
import * as path from "path";
import { isInsideWorkspace } from "../callersCore";
import { requestWithRetry } from "../daemonClient";
import { languageForFile } from "../language";
import {
  DEFAULT_OUTLINE_BUDGET,
  DEFAULT_OUTLINE_DEPTH,
  DEFAULT_OUTLINE_DIR_MAX_FILES,
  OUTLINE_SHELL_SAFE_BYTES,
  budgetDirectoryOutlineResults,
  collectOutlineDirectoryFiles,
  compileOutlineMatchPattern,
  formatOutlineResultText,
  parseOutlineKindFilter,
  type OutlineOutcomeData,
  type OutlineResult,
  type OutlineSymbolKind,
} from "../outlineCore";
import { canonicalRoot, repoRootFor, resolveCommandFilePath, validateExplicitRoot } from "../paths";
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
  exportedSpecified?: boolean;
  depth: number;
  budget: number;
  budgetSpecified?: boolean;
  depthSpecified?: boolean;
  /** `--no-doc`: no doc summaries. */
  noDoc?: boolean;
  /** `--comments`: whole doc text and body comments, for indexing tools. An
   *  index must have no holes, so nothing is budgeted and directories are not capped. */
  comments?: boolean;
  match?: string;
  kind?: string;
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
  return resolveCommandFilePath(rawFile, cwd, explicitRoot);
}

/** Format a single resolved `OutlineResult` into scannable text. */
export function formatOutlineText(
  result: OutlineResult,
  workspaceRoot: string,
  opts?: { match?: string; kinds?: readonly OutlineSymbolKind[] },
): string {
  return formatOutlineResultText(result, workspaceRoot, opts);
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

function formatMultiFileOmittedFooter(omittedFiles: number): string {
  if (omittedFiles <= 0) {
    return "";
  }
  return `\n... (+${omittedFiles} more ${omittedFiles === 1 ? "file" : "files"} omitted by --budget; filter with --match <re> or target a subdirectory)`;
}

/** Enforce a shared byte ceiling on multi-file non-directory `c80 outline`
 *  batches when `budget > 0`, dropping trailing failed items before resolved
 *  files so partial-success batches preserve valid files and exit `0`. Under
 *  explicit `--budget`, existing `allocateBatchOutlineBudgets` header retention
 *  for all-`ok` batches is preserved unless output exceeds the shell ceiling. */
export function enforceMultiFileOutlineBatchByteCap(params: {
  items: readonly BatchOutlineItem[];
  workspaceRoot: string;
  budget: number;
  budgetSpecified: boolean;
}): {
  items: BatchOutlineItem[];
  omittedFiles: number;
  textOverride?: string;
} {
  const { items, workspaceRoot, budget, budgetSpecified } = params;
  if (!Number.isInteger(budget) || budget <= 0 || items.length <= 1) {
    return { items: [...items], omittedFiles: 0 };
  }

  const maxBytes = budgetSpecified ? budget * 4 : Math.min(budget * 4, OUTLINE_SHELL_SAFE_BYTES);
  const okOnlyCeiling = budgetSpecified ? Math.max(maxBytes, OUTLINE_SHELL_SAFE_BYTES) : maxBytes;
  const sections = items.map((item) => {
    if (item.ok && item.result !== undefined) {
      return formatOutlineText(item.result, workspaceRoot);
    }
    const err = item.error ?? { code: "internal" as CliErrorCode, message: "outline failed" };
    return `${item.file}: ${err.code}: ${err.message}`;
  });
  const sectionBytes = sections.map((s) => Buffer.byteLength(s, "utf8"));
  const sepBytes = Buffer.byteLength("\n---\n", "utf8");

  const keptIndices = items.map((_, i) => i);
  let totalBytes =
    sectionBytes.reduce((sum, n) => sum + n, 0) + Math.max(0, keptIndices.length - 1) * sepBytes;
  let omittedFiles = 0;

  while (keptIndices.length > 1) {
    const footerBytes = Buffer.byteLength(formatMultiFileOmittedFooter(omittedFiles), "utf8");
    let dropPos = -1;
    for (let pos = keptIndices.length - 1; pos >= 0; pos--) {
      if (!items[keptIndices[pos]].ok) {
        dropPos = pos;
        break;
      }
    }
    const ceiling = dropPos >= 0 ? maxBytes : okOnlyCeiling;
    if (totalBytes + footerBytes <= ceiling) {
      break;
    }
    const removePos = dropPos >= 0 ? dropPos : keptIndices.length - 1;
    const [removedIdx] = keptIndices.splice(removePos, 1);
    totalBytes -= sectionBytes[removedIdx] + sepBytes;
    omittedFiles += 1;
  }

  if (omittedFiles === 0) {
    return { items: [...items], omittedFiles: 0 };
  }

  const keptItems = keptIndices.map((idx) => items[idx]);
  const keptText = keptIndices.map((idx) => sections[idx]).join("\n---\n");
  return {
    items: keptItems,
    omittedFiles,
    textOverride: `${keptText}${formatMultiFileOmittedFooter(omittedFiles)}`,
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
  directory?: boolean;
  totalFiles?: number;
  omittedFiles?: number;
  compacted?: boolean;
  textOverride?: string;
}): OutlineOutcome {
  const {
    items,
    workspaceRoot,
    started,
    processStartMs,
    warnings,
    directory,
    totalFiles,
    omittedFiles,
    compacted,
    textOverride,
  } = params;
  const textSections = items.map((item) => {
    if (item.ok && item.result !== undefined) {
      return formatOutlineText(item.result, workspaceRoot);
    }
    const err = item.error ?? { code: "internal" as CliErrorCode, message: "outline failed" };
    return `${item.file}: ${err.code}: ${err.message}`;
  });

  const anyOk = items.some((item) => item.ok);
  const batchResult: BatchOutlineResult = {
    batch: true,
    results: [...items],
    ...(directory === true ? { directory: true } : {}),
    ...(totalFiles !== undefined ? { totalFiles } : {}),
    ...(omittedFiles !== undefined ? { omittedFiles } : {}),
    ...(compacted === true ? { compacted: true } : {}),
  };
  const renderedText = textOverride ?? textSections.join("\n---\n");
  const meta = {
    workspaceRoot,
    ...(processStartMs !== undefined ? { coldStartMs: Math.max(0, started - processStartMs) } : {}),
    queryMs: Date.now() - started,
    warnings: warnings ?? [],
  };

  if (anyOk) {
    return {
      exitCode: EXIT_OK,
      text: renderedText,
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
    text: renderedText,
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

export async function runOutline(rawOpts: OutlineOptions): Promise<OutlineOutcome> {
  const opts = rawOpts.comments === true ? { ...rawOpts, budget: 0, budgetSpecified: true } : rawOpts;
  const maxDirFiles = opts.comments === true ? Number.MAX_SAFE_INTEGER : DEFAULT_OUTLINE_DIR_MAX_FILES;
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  let explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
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

  let matchPattern: string | undefined;
  if (opts.match !== undefined) {
    const compiled = compileOutlineMatchPattern(opts.match);
    if (!compiled.ok) {
      return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", compiled.message);
    }
    matchPattern = compiled.pattern;
  }

  let kindFilter: OutlineSymbolKind[] | undefined;
  if (opts.kind !== undefined) {
    const parsedKinds = parseOutlineKindFilter(opts.kind);
    if (!parsedKinds.ok) {
      return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "usage", parsedKinds.message);
    }
    kindFilter = [...parsedKinds.kinds];
  }
  const hasFilter = matchPattern !== undefined || kindFilter !== undefined;

  if (opts.root !== undefined) {
    const rootCheck = validateExplicitRoot(opts.root);
    if (!rootCheck.ok) {
      return failure(fallbackWorkspaceRoot, started, opts.processStartMs, "not-found", rootCheck.message);
    }
    explicitRoot = rootCheck.canonical;
  }

  // Detect whether any positional target resolves to an existing directory on disk.
  const resolvedInputs = opts.files.map((rawFile) => {
    const abs = resolveTargetFilePath(rawFile, cwdRoot, explicitRoot);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(abs);
    } catch {
      stat = undefined;
    }
    return { rawFile, abs, stat };
  });
  const hasDirectoryTarget = resolvedInputs.some((entry) => entry.stat?.isDirectory() === true);

  // Directory mode (`c80 outline <dir...>` or mixed dir + file targets).
  if (hasDirectoryTarget) {
    const existingTargets = resolvedInputs
      .filter((e) => e.stat !== undefined)
      .map((e) => canonicalRoot(e.abs));
    const commonAncestorDir = (paths: readonly string[]): string => {
      let cur = paths[0];
      try {
        if (fs.statSync(cur).isFile()) {
          cur = path.dirname(cur);
        }
      } catch {
        cur = path.dirname(cur);
      }
      for (let i = 1; i < paths.length; i++) {
        while (!isInsideWorkspace(paths[i], cur)) {
          const parent = path.dirname(cur);
          if (parent === cur) {
            break;
          }
          cur = parent;
        }
      }
      return cur;
    };
    let workspaceRoot: string;
    if (explicitRoot !== undefined) {
      workspaceRoot = explicitRoot;
    } else if (existingTargets.length > 0) {
      const firstCandidate = repoRootFor(
        existingTargets[0],
        !isInsideWorkspace(existingTargets[0], cwdRoot) ? existingTargets[0] : cwdRoot,
      );
      if (existingTargets.every((t) => isInsideWorkspace(t, firstCandidate))) {
        workspaceRoot = firstCandidate;
      } else {
        const cwdCandidate = repoRootFor(cwdRoot, cwdRoot);
        workspaceRoot = existingTargets.every((t) => isInsideWorkspace(t, cwdCandidate))
          ? cwdCandidate
          : commonAncestorDir(existingTargets);
      }
    } else {
      workspaceRoot = repoRootFor(cwdRoot, cwdRoot);
    }

    const dirPaths = resolvedInputs.filter((e) => e.stat?.isDirectory() === true).map((e) => e.abs);
    const discoveredCanon = new Set<string>();
    const collected = collectOutlineDirectoryFiles(dirPaths, workspaceRoot, {
      maxFiles: maxDirFiles,
      outDiscovered: discoveredCanon,
    });
    const seenCanon = new Set(collected.files.map((f) => f.file));
    const expandedEntries: Array<
      | { kind: "file"; rawFile: string; file: string; languageId: string }
      | { kind: "error"; rawFile: string; code: CliErrorCode; message: string }
    > = collected.files.map((f) => ({
      kind: "file",
      rawFile: f.relPath,
      file: f.file,
      languageId: f.languageId,
    }));

    let extraTotal = 0;
    let extraCapOmitted = 0;
    for (const entry of resolvedInputs) {
      if (entry.stat?.isDirectory() === true) {
        continue;
      }
      if (entry.stat === undefined || !entry.stat.isFile()) {
        expandedEntries.push({
          kind: "error",
          rawFile: entry.rawFile,
          code: "not-found",
          message: `file not found: ${entry.rawFile}`,
        });
        extraTotal += 1;
        continue;
      }
      const canon = canonicalRoot(entry.abs);
      if (seenCanon.has(canon) || discoveredCanon.has(canon)) {
        continue;
      }
      const languageId = languageForFile(canon);
      if (languageId === undefined || !OUTLINE_LANGUAGES.has(languageId)) {
        expandedEntries.push({
          kind: "error",
          rawFile: entry.rawFile,
          code: "unsupported-language",
          message: `no outline extractor handles ${path.extname(canon) || "this file type"}`,
        });
        extraTotal += 1;
        continue;
      }
      discoveredCanon.add(canon);
      extraTotal += 1;
      if (seenCanon.size >= maxDirFiles) {
        extraCapOmitted += 1;
        continue;
      }
      seenCanon.add(canon);
      expandedEntries.push({
        kind: "file",
        rawFile: displayPath(canon, workspaceRoot),
        file: canon,
        languageId,
      });
    }

    const totalFiles = collected.totalFiles + extraTotal;
    const capOmittedFiles = collected.omittedFiles + extraCapOmitted;

    if (expandedEntries.length === 0) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no supported source files found in ${opts.files.join(", ")}`,
      );
    }

    const slots = new Array<BatchOutlineItem>(expandedEntries.length);
    const daemonPayloads: Array<{
      index: number;
      rawFile: string;
      file: string;
      languageId: string;
      projectRoot: string;
    }> = [];
    for (let i = 0; i < expandedEntries.length; i++) {
      const entry = expandedEntries[i];
      if (entry.kind === "error") {
        slots[i] = {
          file: entry.rawFile,
          ok: false,
          error: { code: entry.code, message: entry.message },
        };
        continue;
      }
      const projectRoot = canonicalRoot(
        projectRootForFile(entry.file, entry.languageId) ??
          (isInsideWorkspace(entry.file, workspaceRoot) ? workspaceRoot : path.dirname(entry.file)),
      );
      daemonPayloads.push({
        index: i,
        rawFile: entry.rawFile,
        file: entry.file,
        languageId: entry.languageId,
        projectRoot,
      });
    }

    // Directory mode defaults: `exportedOnly: true` and `depth: 1` when
    // omitted, overridden cleanly by explicit `--exported`/`--all`/`--depth` or filters.
    const effectiveExportedOnly = opts.exportedSpecified === true ? opts.exportedOnly : !hasFilter;
    const implicitExportedDefault = opts.exportedSpecified !== true && !hasFilter && effectiveExportedOnly;
    const effectiveDepth = opts.depthSpecified === true ? opts.depth : 1;
    const effectiveDepthSpecified = opts.depthSpecified === true;
    const effectiveBudget = opts.budget ?? DEFAULT_OUTLINE_BUDGET;
    const effectiveBudgetSpecified = opts.budgetSpecified === true;

    if (daemonPayloads.length === 0) {
      const budgeted = budgetDirectoryOutlineResults({
        items: slots,
        workspaceRoot,
        budget: effectiveBudget,
        budgetSpecified: effectiveBudgetSpecified,
        capOmittedFiles,
        exportedOnly: effectiveExportedOnly,
        implicitExportedDefault,
        match: matchPattern,
        kinds: kindFilter,
      });
      return buildBatchOutlineOutcome({
        items: budgeted.items,
        workspaceRoot,
        started,
        processStartMs: opts.processStartMs,
        directory: true,
        totalFiles,
        omittedFiles: budgeted.omittedFiles,
        compacted: budgeted.compacted,
        textOverride: budgeted.text,
      });
    }

    try {
      const reply = (await requestWithRetry(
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
          totalBatchItems: expandedEntries.length,
          exportedOnly: effectiveExportedOnly,
          depth: effectiveDepth,
          budget: 0,
          directoryMode: true,
          budgetSpecified: effectiveBudgetSpecified,
          depthSpecified: effectiveDepthSpecified,
          ...(matchPattern !== undefined ? { match: matchPattern } : {}),
          ...(kindFilter !== undefined ? { kinds: kindFilter } : {}),
          ...(opts.noDoc === true ? { noDoc: true } : {}),
          ...(opts.comments === true ? { comments: true } : {}),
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
      for (const slot of slots) {
        if (slot !== undefined && slot.ok && slot.result?.inactiveCfgHint === true) {
          warningSet.add(
            `${displayPath(slot.result.file, workspaceRoot)}: 0 active symbols; file contains inactive #[cfg(...)] items`,
          );
        }
      }

      const budgeted = budgetDirectoryOutlineResults({
        items: slots,
        workspaceRoot,
        budget: effectiveBudget,
        budgetSpecified: effectiveBudgetSpecified,
        capOmittedFiles,
        exportedOnly: effectiveExportedOnly,
        implicitExportedDefault,
        match: matchPattern,
        kinds: kindFilter,
      });

      return buildBatchOutlineOutcome({
        items: budgeted.items,
        workspaceRoot,
        started,
        processStartMs: opts.processStartMs,
        warnings: [...warningSet],
        directory: true,
        totalFiles,
        omittedFiles: budgeted.omittedFiles,
        compacted: budgeted.compacted,
        textOverride: budgeted.text,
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

  // Single-file mode.
  if (opts.files.length === 1) {
    const rawFile = opts.files[0];
    const targetFile = resolvedInputs[0].abs;
    const workspaceRoot = explicitRoot ?? repoRootFor(targetFile, cwdRoot);
    const stat = resolvedInputs[0].stat;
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
      const reply = (await requestWithRetry(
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
          ...(matchPattern !== undefined ? { match: matchPattern } : {}),
          ...(kindFilter !== undefined ? { kinds: kindFilter } : {}),
          ...(opts.noDoc === true ? { noDoc: true } : {}),
          ...(opts.comments === true ? { comments: true } : {}),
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
      const warnings = [...csharpWarningsFor(languageId, projectRoot, targetFile)];
      if (result.inactiveCfgHint === true) {
        warnings.push(
          `${displayPath(result.file, workspaceRoot)}: 0 active symbols; file contains inactive #[cfg(...)] items`,
        );
      }
      return {
        exitCode: EXIT_OK,
        text: formatOutlineText(result, workspaceRoot, { match: matchPattern, kinds: kindFilter }),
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

  const effectiveBudget = opts.budget ?? DEFAULT_OUTLINE_BUDGET;
  const effectiveBudgetSpecified = opts.budgetSpecified === true;
  const maxBatchBytes =
    effectiveBudget > 0
      ? effectiveBudgetSpecified
        ? effectiveBudget * 4
        : Math.min(effectiveBudget * 4, OUTLINE_SHELL_SAFE_BYTES)
      : 0;

  if (daemonPayloads.length === 0) {
    const capped = enforceMultiFileOutlineBatchByteCap({
      items: slots,
      workspaceRoot,
      budget: effectiveBudget,
      budgetSpecified: effectiveBudgetSpecified,
    });
    return buildBatchOutlineOutcome({
      items: capped.items,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      ...(capped.omittedFiles > 0 ? { omittedFiles: capped.omittedFiles } : {}),
      ...(capped.textOverride !== undefined ? { textOverride: capped.textOverride } : {}),
    });
  }

  try {
    let preErrorOverheadBytes = 0;
    for (const slot of slots) {
      if (slot !== undefined && !slot.ok) {
        const err = slot.error ?? { code: "internal" as CliErrorCode, message: "outline failed" };
        preErrorOverheadBytes += Buffer.byteLength(`${slot.file}: ${err.code}: ${err.message}`, "utf8");
      }
    }
    // Cap pre-daemon error overhead so leading missing/unsupported files cannot
    // starve valid files before post-daemon batch omission drops excess errors.
    if (effectiveBudget > 0 && daemonPayloads.length > 0) {
      preErrorOverheadBytes = Math.min(preErrorOverheadBytes, Math.floor(maxBatchBytes / 2));
    }
    const reply = (await requestWithRetry(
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
        budget: effectiveBudget,
        ...(opts.budgetSpecified !== undefined ? { budgetSpecified: opts.budgetSpecified } : {}),
        ...(opts.depthSpecified !== undefined ? { depthSpecified: opts.depthSpecified } : {}),
        ...(matchPattern !== undefined ? { match: matchPattern } : {}),
        ...(kindFilter !== undefined ? { kinds: kindFilter } : {}),
        ...(opts.noDoc === true ? { noDoc: true } : {}),
        ...(opts.comments === true ? { comments: true } : {}),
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
    for (const slot of slots) {
      if (slot !== undefined && slot.ok && slot.result?.inactiveCfgHint === true) {
        warningSet.add(
          `${displayPath(slot.result.file, workspaceRoot)}: 0 active symbols; file contains inactive #[cfg(...)] items`,
        );
      }
    }

    const capped = enforceMultiFileOutlineBatchByteCap({
      items: slots,
      workspaceRoot,
      budget: effectiveBudget,
      budgetSpecified: effectiveBudgetSpecified,
    });
    return buildBatchOutlineOutcome({
      items: capped.items,
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      warnings: [...warningSet],
      ...(capped.omittedFiles > 0 ? { omittedFiles: capped.omittedFiles } : {}),
      ...(capped.textOverride !== undefined ? { textOverride: capped.textOverride } : {}),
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
