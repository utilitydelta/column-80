/**
 * `c80 shape <TypeName>` — bounded cross-file type shape from the CLI.
 *
 * Addressing is name-first. `--file` anchors both the language and the project
 * root; `--lang` anchors the language at the current repo root; neither is an
 * `ambiguous-language` refusal in a polyglot repo rather than a guess.
 */
import * as fs from "fs";
import * as path from "path";
import { canonicalRoot, repoRootFor } from "../paths";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languagesAtRoot, projectRootForFile, projectRootForLanguage } from "../projectPool";
import { languageForFile } from "../language";
import { formatCandidateSummary, type AmbiguousCandidate } from "../addressing";
import { isInsideWorkspace } from "../callersCore";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import type { ShapeResult } from "../shapeCore";
import type { BatchShapeItem, BatchShapeResult, CliEnvelope, CliErrorCode } from "../protocol";
import { EXIT_OK, EXIT_REFUSAL } from "../protocol";

export interface ShapeOptions {
  typeName?: string;
  typeNames?: string[];
  file?: string;
  lang?: string;
  budget: number;
  /** How long to wait for cold indexing; 0 means `--no-wait`. */
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface ShapeOutcome {
  exitCode: number;
  envelope: CliEnvelope<ShapeResult | BatchShapeResult>;
  text: string;
}

export type DaemonBatchItem =
  | { typeName: string; status: "ok"; shape: ShapeResult }
  | { typeName: string; status: "ambiguous"; candidates?: AmbiguousCandidate[] }
  | { typeName: string; status: "not-found" }
  | { typeName: string; status: "error"; message: string; errorCode?: string };

function displayPath(absPath: string, workspaceRoot: string): string {
  if (!path.isAbsolute(absPath)) {
    return absPath;
  }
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

/** Format a single resolved `ShapeResult` in text mode with 1-based `:definedLine`. */
export function formatShapeText(shape: ShapeResult, workspaceRoot?: string): string {
  const shownFile =
    shape.definedIn !== undefined
      ? workspaceRoot !== undefined
        ? displayPath(shape.definedIn, workspaceRoot)
        : shape.definedIn
      : undefined;
  const location =
    shownFile !== undefined
      ? shape.definedLine !== undefined
        ? `${shownFile}:${shape.definedLine}`
        : shownFile
      : "?";
  return [
    `${shape.typeName} (${shape.languageId}) in ${location}`,
    ...(shape.importLine !== undefined ? [`import: ${shape.importLine}`] : []),
    shape.block.trimEnd(),
  ]
    .filter((part) => part.length > 0)
    .join("\n");
}

/** Assemble the batch CLI envelope, text sections (`\n---\n`), and exit code
 *  (`0` when at least one symbol resolved, `2` when all failed). */
export function buildBatchShapeOutcome(params: {
  rawItems: readonly DaemonBatchItem[];
  languageId: string;
  projectRoot: string;
  workspaceRoot: string;
  started: number;
  processStartMs?: number;
  warnings?: string[];
}): ShapeOutcome {
  const { rawItems, languageId, projectRoot, workspaceRoot, started, processStartMs, warnings } = params;
  const items: BatchShapeItem[] = [];
  const textSections: string[] = [];

  for (const raw of rawItems) {
    if (raw.status === "ok") {
      items.push({ typeName: raw.typeName, ok: true, result: raw.shape });
      textSections.push(formatShapeText(raw.shape, workspaceRoot));
    } else if (raw.status === "ambiguous") {
      const candidates = Array.isArray(raw.candidates) ? raw.candidates : [];
      const summary = formatCandidateSummary(candidates);
      const message = `multiple ${languageId} declarations named ${raw.typeName} found${summary ? ` (${summary})` : ""}`;
      items.push({
        typeName: raw.typeName,
        ok: false,
        error: {
          code: "ambiguous-symbol",
          message,
          details: { languageId, projectRoot, typeName: raw.typeName, candidates },
        },
      });
      textSections.push(`${raw.typeName}: ambiguous-symbol: ${message}`);
    } else if (raw.status === "error") {
      const missing = isToolchainMissingError(undefined, raw.message, raw.errorCode);
      const code: CliErrorCode = missing ? "toolchain-missing" : "daemon-error";
      items.push({
        typeName: raw.typeName,
        ok: false,
        error: { code, message: raw.message },
      });
      textSections.push(`${raw.typeName}: ${code}: ${raw.message}`);
    } else {
      const message = `no ${languageId} type named ${raw.typeName} resolved from ${projectRoot}`;
      items.push({
        typeName: raw.typeName,
        ok: false,
        error: { code: "not-found", message },
      });
      textSections.push(`${raw.typeName}: not-found: ${message}`);
    }
  }

  const anyOk = items.some((item) => item.ok);
  const batchResult: BatchShapeResult = { batch: true, results: items };
  const meta = {
    workspaceRoot,
    projectRoot,
    languageId,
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
        command: "shape",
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
      command: "shape",
      result: batchResult,
      error: {
        code: firstCode,
        message: `all ${items.length} shape queries failed`,
        details: batchResult,
      },
      meta,
    },
  };
}

function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function failure(
  workspaceRoot: string,
  started: number,
  processStartMs: number | undefined,
  code:
    | "usage"
    | "unsupported-language"
    | "ambiguous-language"
    | "ambiguous-symbol"
    | "not-found"
    | "warming"
    | "daemon-error"
    | "toolchain-missing",
  message: string,
  details?: unknown,
  warnings?: string[],
): ShapeOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: `${code}: ${message}`,
    envelope: {
      ok: false,
      command: "shape",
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

const SHAPE_LANGUAGES = new Set([
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
]);

function projectKind(languageId: string): string {
  switch (languageId) {
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return "typescript";
    default:
      return languageId;
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

/** Narrow candidate roots to those most specific to `cwdRoot`:
 *  1. manifests at or below `cwdRoot` take precedence over ancestor manifests
 *     (e.g. a TS package inside a polyglot repo whose root has `Cargo.toml`);
 *  2. otherwise keep the nearest enclosing ancestor(s) (longest path prefix). */
function narrowToCwd(
  entries: Array<{ projectRoot: string; languageId: string }>,
  cwdRoot: string,
): Array<{ projectRoot: string; languageId: string }> {
  const local = entries.filter((entry) => isSameOrInside(entry.projectRoot, cwdRoot));
  if (local.length > 0) {
    return local;
  }
  const enclosing = entries.filter((entry) => isSameOrInside(cwdRoot, entry.projectRoot));
  if (enclosing.length === 0) {
    return entries;
  }
  const deepest = Math.max(...enclosing.map((entry) => entry.projectRoot.length));
  return enclosing.filter((entry) => entry.projectRoot.length === deepest);
}

function languagesAgree(fileLang: string, explicitLang: string): boolean {
  if (fileLang === explicitLang) {
    return true;
  }
  return (
    (explicitLang === "typescript" && fileLang === "typescriptreact") ||
    (explicitLang === "javascript" && fileLang === "javascriptreact")
  );
}

export async function runShape(opts: ShapeOptions): Promise<ShapeOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  // Daemon keying uses the enclosing repo root (so nested packages share one
  // c80d), while project discovery stays anchored at `cwdRoot` first so a
  // package subdirectory resolves its own manifest instead of a sibling.
  const workspaceRoot = repoRootFor(opts.file !== undefined ? path.resolve(opts.file) : cwdRoot, cwdRoot);

  const typeNames =
    opts.typeNames !== undefined
      ? opts.typeNames
      : opts.typeName !== undefined
        ? [opts.typeName]
        : [];
  if (typeNames.length === 0) {
    return failure(workspaceRoot, started, opts.processStartMs, "usage", "shape needs a type name");
  }
  if (typeNames.some((n) => typeof n !== "string" || n.trim().length === 0)) {
    return failure(workspaceRoot, started, opts.processStartMs, "usage", "shape type name must not be empty");
  }

  let languageId: string | undefined;
  let projectRoot: string | undefined;
  let targetFile: string | undefined;

  if (opts.file !== undefined) {
    targetFile = realPath(opts.file);
    const inferred = languageForFile(targetFile);
    if (opts.lang !== undefined && inferred !== undefined && !languagesAgree(inferred, opts.lang)) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `--file (${inferred}) conflicts with --lang ${opts.lang}; pass one or ensure they agree`,
        { file: targetFile, fileLanguageId: inferred, lang: opts.lang },
      );
    }
    if (!fs.existsSync(targetFile)) {
      return failure(workspaceRoot, started, opts.processStartMs, "not-found", `file not found: ${opts.file}`);
    }
    languageId = inferred;
    if (languageId === undefined) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no shape extractor handles ${path.extname(targetFile) || "this file type"}`,
      );
    }
    projectRoot =
      projectRootForFile(targetFile, languageId) ??
      (isSameOrInside(targetFile, workspaceRoot) ? workspaceRoot : path.dirname(targetFile));
  } else if (opts.lang !== undefined) {
    if (!SHAPE_LANGUAGES.has(opts.lang)) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no shape pipeline for ${opts.lang}`,
      );
    }
    languageId = opts.lang;
    const wanted = projectKind(opts.lang);
    const localNearest = projectRootForLanguage(cwdRoot, opts.lang);
    const localEntries = languagesAtRoot(cwdRoot).filter((entry) => entry.languageId === wanted);
    const repoEntries = languagesAtRoot(workspaceRoot).filter((entry) => entry.languageId === wanted);
    projectRoot =
      localNearest ??
      localEntries[0]?.projectRoot ??
      repoEntries[0]?.projectRoot ??
      projectRootForLanguage(workspaceRoot, opts.lang);
    if (projectRoot === undefined) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no ${opts.lang} project manifest at or above ${cwdRoot}`,
      );
    }
  } else {
    const cwdEntries = narrowToCwd(languagesAtRoot(cwdRoot), cwdRoot);
    const entries = cwdEntries.length > 0 ? cwdEntries : languagesAtRoot(workspaceRoot);
    const langs = [...new Set(entries.map((entry) => entry.languageId))];
    if (langs.length > 1) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "ambiguous-language",
        `multiple language roots detected (${langs.join(", ")}); pass --file <path> or --lang <id>`,
        { candidates: langs, roots: entries },
      );
    }
    if (entries.length === 0) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no language project detected at or below ${cwdRoot}`,
      );
    }
    languageId = entries[0].languageId;
    projectRoot = entries[0].projectRoot;
  }

  const root = canonicalRoot(projectRoot);
  if (!SHAPE_LANGUAGES.has(languageId)) {
    return failure(
      workspaceRoot,
      started,
      opts.processStartMs,
      "unsupported-language",
      `no shape pipeline for ${languageId}`,
    );
  }
  try {
    await ensureDaemon(workspaceRoot);
    if (typeNames.length > 1) {
      const batchReply = (await requestOnce(
        workspaceRoot,
        "shapeBatch",
        {
          projectRoot: root,
          languageId,
          typeNames,
          budget: opts.budget,
          waitReadyMs: opts.waitReadyMs,
          noWait: opts.noWait,
          ...(targetFile !== undefined ? { targetFile } : {}),
        },
        opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
      )) as { warming: true } | { items: DaemonBatchItem[] };
      if ("warming" in batchReply) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "warming",
          `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
          { languageId, projectRoot: root },
        );
      }
      return buildBatchShapeOutcome({
        rawItems: batchReply.items,
        languageId,
        projectRoot: root,
        workspaceRoot,
        started,
        processStartMs: opts.processStartMs,
        warnings: csharpWarningsFor(languageId, root, targetFile),
      });
    }

    const singleTypeName = typeNames[0];
    const result = (await requestOnce(
      workspaceRoot,
      "shape",
      {
        projectRoot: root,
        languageId,
        typeName: singleTypeName,
        budget: opts.budget,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
        ...(targetFile !== undefined ? { targetFile } : {}),
      },
      opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000),
    )) as ShapeResult | { warming: true } | { ambiguous: true; candidates?: AmbiguousCandidate[] } | null;
    if (result !== null && "warming" in result && result.warming === true) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "warming",
        `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
        { languageId, projectRoot: root },
      );
    }
    if (result !== null && "ambiguous" in result && result.ambiguous === true) {
      const candidates = Array.isArray(result.candidates) ? result.candidates : [];
      const summary = formatCandidateSummary(candidates);
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "ambiguous-symbol",
        `multiple ${languageId} declarations named ${singleTypeName} found${summary ? ` (${summary})` : ""}`,
        { languageId, projectRoot: root, typeName: singleTypeName, candidates },
        csharpWarningsFor(languageId, root, targetFile),
      );
    }
    if (result === null) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no ${languageId} type named ${singleTypeName} resolved from ${root}`,
        undefined,
        csharpWarningsFor(languageId, root, targetFile),
      );
    }
    const shape = result as ShapeResult;
    const text = formatShapeText(shape, workspaceRoot);
    return {
      exitCode: EXIT_OK,
      text,
      envelope: {
        ok: true,
        command: "shape",
        result: shape,
        meta: {
          workspaceRoot,
          projectRoot: root,
          languageId,
          ...(opts.processStartMs !== undefined ? { coldStartMs: Math.max(0, started - opts.processStartMs) } : {}),
          queryMs: Date.now() - started,
          warnings: csharpWarningsFor(languageId, root, targetFile),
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
