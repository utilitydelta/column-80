/**
 * `c80 shape <TypeName>` — bounded cross-file type shape from the CLI.
 *
 * Addressing is name-first. `--file` anchors both the language and the project
 * root; `--lang` anchors the language at the current repo root; neither is an
 * `ambiguous-language` refusal in a polyglot repo rather than a guess.
 */
import * as fs from "fs";
import * as path from "path";
import { canonicalRoot } from "../paths";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languagesAtRoot, projectRootForFile, projectRootForLanguage } from "../projectPool";
import { languageForFile } from "../language";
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

export async function runShape(opts: ShapeOptions): Promise<ShapeOutcome> {
  const started = Date.now();
  const workspaceRoot = canonicalRoot(process.cwd());

  let languageId: string | undefined;
  let projectRoot: string | undefined;
  let targetFile: string | undefined;

  if (opts.file !== undefined) {
    targetFile = realPath(opts.file);
    if (!fs.existsSync(targetFile)) {
      return failure(workspaceRoot, started, opts.processStartMs, "not-found", `file not found: ${opts.file}`);
    }
    languageId = languageForFile(targetFile);
    if (languageId === undefined) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no shape extractor handles ${path.extname(targetFile) || "this file type"}`,
      );
    }
    projectRoot = projectRootForFile(targetFile, languageId) ?? workspaceRoot;
  } else if (opts.lang !== undefined) {
    languageId = opts.lang;
    const wanted = projectKind(opts.lang);
    const entries = languagesAtRoot(workspaceRoot).filter((entry) => entry.languageId === wanted);
    projectRoot = entries[0]?.projectRoot ?? projectRootForLanguage(workspaceRoot, opts.lang);
    if (projectRoot === undefined) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "not-found",
        `no ${opts.lang} project manifest at or above ${workspaceRoot}`,
      );
    }
  } else {
    const entries = languagesAtRoot(workspaceRoot);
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
        `no language project detected at or below ${workspaceRoot}`,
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
    )) as ShapeResult | { warming: true } | null;
    if (result !== null && "warming" in result && result.warming === true) {
      return failure(
        root,
        started,
        opts.processStartMs,
        "warming",
        `the ${languageId} extractor is still warming; retry, or allow --wait-ready`,
        { languageId, projectRoot: root },
      );
    }
    if (result === null) {
      return failure(
        root,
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
