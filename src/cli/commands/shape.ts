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
import type { AmbiguousCandidate } from "../addressing";
import type { ShapeResult } from "../shapeCore";
import type { CliEnvelope } from "../protocol";
import { EXIT_OK, EXIT_REFUSAL } from "../protocol";

export interface ShapeOptions {
  typeName: string;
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
  envelope: CliEnvelope<ShapeResult>;
  text: string;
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
        warnings: [],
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
    const result = (await requestOnce(
      workspaceRoot,
      "shape",
      {
        projectRoot: root,
        languageId,
        typeName: opts.typeName,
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
      const summary = candidates.map((c) => `${c.file}:${c.line}`).join(", ");
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "ambiguous-symbol",
        `multiple ${languageId} declarations named ${opts.typeName} found${summary ? ` (${summary})` : ""}`,
        { languageId, projectRoot: root, typeName: opts.typeName, candidates },
      );
    }
    if (result === null) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no ${languageId} type named ${opts.typeName} resolved from ${root}`,
      );
    }
    const shape = result as ShapeResult;
    const text = [
      `${shape.typeName} (${shape.languageId}) in ${shape.definedIn ?? "?"}`,
      ...(shape.importLine !== undefined ? [`import: ${shape.importLine}`] : []),
      shape.block,
    ]
      .filter((part) => part.length > 0)
      .join("\n");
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
          warnings: [],
        },
      },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missing = /ENOENT|not installed|could not start|not found on PATH/i.test(message);
    return failure(
      workspaceRoot,
      started,
      opts.processStartMs,
      missing ? "toolchain-missing" : "daemon-error",
      message,
    );
  }
}
