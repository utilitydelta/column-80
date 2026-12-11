/**
 * `c80 shape <TypeName>` — bounded cross-file type shape from the CLI.
 *
 * Addressing is name-first. `--file` anchors both the language and the project
 * root; `--lang` anchors the language at the current repo root; neither is an
 * `ambiguous-language` refusal in a polyglot repo rather than a guess.
 */
import * as fs from "fs";
import * as path from "path";
import { canonicalRoot, repoRootFor, resolveCommandFilePath } from "../paths";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languagesAtRoot, projectRootForFile, projectRootForLanguage } from "../projectPool";
import { languageForFile, parseLanguageFlag, VALID_LANGUAGE_FLAG_LIST } from "../language";
import { formatCandidateSummary, type AmbiguousCandidate } from "../addressing";
import { isInsideWorkspace } from "../callersCore";
import { csharpWarningsFor, isToolchainMissingError } from "../roslynDiscovery";
import { DEFAULT_SHAPE_BATCH_BUDGET, type ShapeResult } from "../shapeCore";
import type { BatchShapeItem, BatchShapeResult, CliEnvelope, CliErrorCode } from "../protocol";
import { EXIT_OK, EXIT_REFUSAL } from "../protocol";

export interface ShapeOptions {
  typeName?: string;
  typeNames?: string[];
  file?: string;
  lang?: string;
  root?: string;
  budget: number;
  /** True when `--budget` was explicitly passed on the CLI; omitted/false on
   *  multi-type batches applies the shell-safe `DEFAULT_SHAPE_BATCH_BUDGET`. */
  budgetSpecified?: boolean;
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

const DEFAULT_SHAPE_BATCH_BYTE_CEILING = 10_000;
const BATCH_SHAPE_TRUNC_MARKER = "// ... truncated by batch budget";

function enforceDefaultBatchShapeByteCap(
  items: BatchShapeItem[],
  textSections: string[],
  workspaceRoot: string,
  byteCeiling: number,
): string {
  const initialJoined = textSections.join("\n---\n");
  if (Buffer.byteLength(initialJoined, "utf8") <= byteCeiling) {
    return initialJoined;
  }

  interface TrimState {
    baseLines: string[];
    keptCount: number;
    hasMarker: boolean;
  }
  const states = new Map<number, TrimState>();
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (item.ok && item.result !== undefined) {
      const baseLines = item.result.block.trimEnd().split("\n");
      states.set(idx, { baseLines, keptCount: baseLines.length, hasMarker: false });
    }
  }

  const rebuildItem = (idx: number): void => {
    const st = states.get(idx);
    const item = items[idx];
    if (st === undefined || !item.ok || item.result === undefined) {
      return;
    }
    const lines = st.baseLines.slice(0, st.keptCount);
    if (st.hasMarker) {
      lines.push(BATCH_SHAPE_TRUNC_MARKER);
    }
    const updatedShape: ShapeResult = { ...item.result, block: lines.join("\n") };
    items[idx] = { ...item, result: updatedShape };
    textSections[idx] = formatShapeText(updatedShape, workspaceRoot);
  };

  const sectionBytes = textSections.map((s) => Buffer.byteLength(s, "utf8"));
  const sepBytes = Buffer.byteLength("\n---\n", "utf8");
  let totalBytes =
    sectionBytes.reduce((sum, n) => sum + n, 0) + Math.max(0, sectionBytes.length - 1) * sepBytes;

  const syncSectionBytes = (idx: number): void => {
    const nextLen = Buffer.byteLength(textSections[idx], "utf8");
    totalBytes += nextLen - sectionBytes[idx];
    sectionBytes[idx] = nextLen;
  };

  // Pass 1: Fairly water-fill trim the longest multi-line blocks at line boundaries.
  while (totalBytes > byteCeiling) {
    let bestIdx = -1;
    let bestBlockBytes = -1;
    for (const [idx, st] of states.entries()) {
      if (st.keptCount <= 1) {
        continue;
      }
      const blockBytes = Buffer.byteLength(items[idx].result!.block, "utf8");
      if (blockBytes > bestBlockBytes) {
        bestBlockBytes = blockBytes;
        bestIdx = idx;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const st = states.get(bestIdx)!;
    const prevBytes = sectionBytes[bestIdx];
    st.keptCount -= 1;
    st.hasMarker = true;
    rebuildItem(bestIdx);
    syncSectionBytes(bestIdx);
    // If adding the truncation marker made the section no shorter, drop extra
    // trailing lines until the section actually shrinks (or reaches 1 line).
    while (st.keptCount > 1 && sectionBytes[bestIdx] >= prevBytes) {
      st.keptCount -= 1;
      rebuildItem(bestIdx);
      syncSectionBytes(bestIdx);
    }
  }

  // Dedupe integrity pass: strip any `// <T> (shown above)` note whose referent
  // declaration was trimmed out of earlier items during Pass 1 water-fill.
  const SHOWN_ABOVE_LINE_RE = /^\/\/\s+(.+?)\s+\(shown above\)$/;
  const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const findDeclLine = (name: string, defText: string): string | undefined => {
    const nameRe = new RegExp(`\\b${escapeRegExp(name)}\\b`);
    for (const rawLine of defText.split("\n")) {
      const trimmed = rawLine.trim();
      if (
        trimmed.length === 0 ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("/*") ||
        trimmed.startsWith("*") ||
        trimmed.startsWith("#") ||
        trimmed.startsWith("@") ||
        trimmed.startsWith("[")
      ) {
        continue;
      }
      if (nameRe.test(trimmed)) {
        return trimmed;
      }
    }
    return undefined;
  };
  const shownDefs = new Set<string>();
  for (let idx = 0; idx < items.length; idx++) {
    const st = states.get(idx);
    const item = items[idx];
    if (st === undefined || !item.ok || item.result === undefined) {
      continue;
    }
    const keptLines = st.baseLines.slice(0, st.keptCount);
    const removedPlaceholders = new Set<string>();
    const filteredLines: string[] = [];
    for (const line of keptLines) {
      const m = SHOWN_ABOVE_LINE_RE.exec(line.trim());
      if (m !== null && !shownDefs.has(m[1])) {
        removedPlaceholders.add(m[1]);
        continue;
      }
      filteredLines.push(line);
    }
    if (removedPlaceholders.size > 0) {
      const collapsed: string[] = [];
      for (const line of filteredLines) {
        if (line.trim() === "") {
          if (collapsed.length === 0 || collapsed[collapsed.length - 1].trim() === "") {
            continue;
          }
          collapsed.push("");
        } else {
          collapsed.push(line);
        }
      }
      while (collapsed.length > 0 && collapsed[collapsed.length - 1].trim() === "") {
        collapsed.pop();
      }
      st.baseLines = collapsed;
      st.keptCount = collapsed.length;
      const nextDefs = item.result.defs.filter((d) => {
        const m = SHOWN_ABOVE_LINE_RE.exec(d.def.trim());
        return !(m !== null && (removedPlaceholders.has(d.name) || removedPlaceholders.has(m[1])));
      });
      const nextDropped = [...item.result.dropped];
      for (const name of removedPlaceholders) {
        if (!nextDropped.includes(name)) {
          nextDropped.push(name);
        }
      }
      items[idx] = {
        ...item,
        result: { ...item.result, defs: nextDefs, dropped: nextDropped },
      };
      rebuildItem(idx);
      syncSectionBytes(idx);
    }

    const curResult = items[idx].result!;
    const survivingLines = new Set(
      curResult.block
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0),
    );
    for (const d of curResult.defs) {
      if (SHOWN_ABOVE_LINE_RE.test(d.def.trim())) {
        continue;
      }
      const declLine = findDeclLine(d.name, d.def);
      if (declLine !== undefined && survivingLines.has(declLine)) {
        shownDefs.add(d.name);
      }
    }
  }

  // Pass 2: If even 1-line blocks + markers exceed the cap, drop markers first.
  while (totalBytes > byteCeiling) {
    let bestIdx = -1;
    let bestBytes = -1;
    for (const [idx, st] of states.entries()) {
      if (!st.hasMarker) {
        continue;
      }
      if (sectionBytes[idx] > bestBytes) {
        bestBytes = sectionBytes[idx];
        bestIdx = idx;
      }
    }
    if (bestIdx < 0) {
      break;
    }
    const st = states.get(bestIdx)!;
    st.hasMarker = false;
    rebuildItem(bestIdx);
    syncSectionBytes(bestIdx);
  }

  // Pass 3: Extreme fallback when minimal 1-line blocks + headers still exceed
  // `byteCeiling`: omit trailing items with a concise footer.
  let omittedCount = 0;
  const formatFooter = (count: number): string =>
    count > 0 ? `\n... (+${count} more ${count === 1 ? "type" : "types"} omitted by batch budget)` : "";
  while (items.length > 1) {
    const footerBytes = Buffer.byteLength(formatFooter(omittedCount), "utf8");
    if (totalBytes + footerBytes <= byteCeiling) {
      break;
    }
    const removedBytes = sectionBytes.pop() ?? 0;
    items.pop();
    textSections.pop();
    totalBytes -= removedBytes + sepBytes;
    omittedCount += 1;
  }

  return `${textSections.join("\n---\n")}${formatFooter(omittedCount)}`;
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
  budgetSpecified?: boolean;
  budget?: number;
}): ShapeOutcome {
  const { rawItems, languageId, projectRoot, workspaceRoot, started, processStartMs, warnings, budgetSpecified, budget } =
    params;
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

  const byteCeiling =
    items.length > 1 && budgetSpecified === false
      ? DEFAULT_SHAPE_BATCH_BYTE_CEILING
      : items.length > 1 && budget !== undefined && budget > 0
        ? budget * 4
        : undefined;
  const joinedText =
    byteCeiling !== undefined
      ? enforceDefaultBatchShapeByteCap(items, textSections, workspaceRoot, byteCeiling)
      : textSections.join("\n---\n");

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
      text: joinedText,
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
    text: joinedText,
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

function resolveShapeFilePath(rawFile: string, cwd: string, explicitRoot?: string): string {
  return resolveCommandFilePath(rawFile, cwd, explicitRoot);
}

export async function runShape(opts: ShapeOptions): Promise<ShapeOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  const explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  const anchorRoot = explicitRoot ?? cwdRoot;
  const resolvedFile = opts.file !== undefined ? resolveShapeFilePath(opts.file, cwdRoot, explicitRoot) : undefined;
  // Daemon keying uses the explicit `--root` when provided or the enclosing
  // repo root (so nested packages share one c80d), while project discovery
  // stays anchored at `anchorRoot` first so a package subdirectory resolves
  // its own manifest instead of a sibling.
  const workspaceRoot = explicitRoot ?? repoRootFor(resolvedFile ?? cwdRoot, cwdRoot);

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
  if (!Number.isInteger(opts.budget) || opts.budget < 0) {
    return failure(workspaceRoot, started, opts.processStartMs, "usage", "--budget must be a non-negative integer");
  }

  let normalizedLang: string | undefined;
  if (opts.lang !== undefined) {
    normalizedLang = parseLanguageFlag(opts.lang);
    if (normalizedLang === undefined) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `invalid --lang '${opts.lang}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
      );
    }
  }

  let languageId: string | undefined;
  let projectRoot: string | undefined;
  let targetFile: string | undefined;

  if (opts.file !== undefined) {
    targetFile = resolvedFile!;
    const inferred = languageForFile(targetFile);
    if (normalizedLang !== undefined && inferred !== undefined && !languagesAgree(inferred, normalizedLang)) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "usage",
        `--file (${inferred}) conflicts with --lang ${normalizedLang}; pass one or ensure they agree`,
        { file: targetFile, fileLanguageId: inferred, lang: normalizedLang },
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
  } else if (normalizedLang !== undefined) {
    if (!SHAPE_LANGUAGES.has(normalizedLang)) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no shape pipeline for ${normalizedLang}`,
      );
    }
    languageId = normalizedLang;
    const wanted = projectKind(normalizedLang);
    const localNearest = projectRootForLanguage(anchorRoot, normalizedLang);
    const localEntries = languagesAtRoot(anchorRoot).filter((entry) => entry.languageId === wanted);
    const repoEntries = languagesAtRoot(workspaceRoot).filter((entry) => entry.languageId === wanted);
    projectRoot =
      localNearest ??
      localEntries[0]?.projectRoot ??
      repoEntries[0]?.projectRoot ??
      projectRootForLanguage(workspaceRoot, normalizedLang);
    if (projectRoot === undefined) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no ${normalizedLang} project manifest at or above ${anchorRoot}`,
      );
    }
  } else {
    const cwdEntries = narrowToCwd(languagesAtRoot(anchorRoot), anchorRoot);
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
        `no language project detected at or below ${anchorRoot}`,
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
      const budgetSpecified = opts.budgetSpecified !== false;
      const effectiveBatchBudget = budgetSpecified ? opts.budget : DEFAULT_SHAPE_BATCH_BUDGET;
      const batchReply = (await requestOnce(
        workspaceRoot,
        "shapeBatch",
        {
          projectRoot: root,
          workspaceRoot,
          languageId,
          typeNames,
          budget: effectiveBatchBudget,
          budgetSpecified,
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
        budgetSpecified,
        budget: effectiveBatchBudget,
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
