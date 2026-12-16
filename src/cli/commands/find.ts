/**
 * CLI handler for `c80 find <query...>`: batched zero-filepath workspace symbol
 * discovery across Rust, Go, TypeScript/JavaScript, Python, and C# (Roslyn).
 */

import { isDaemonRunning, requestWithRetry } from "../daemonClient";
import {
  DEFAULT_FIND_BUDGET,
  DEFAULT_FIND_MAX_RESULTS,
  formatBatchFindText,
  formatFindText,
  parseFindKindFilter,
  type BatchFindItem,
  type BatchFindResult,
  type FindResult,
} from "../findCore";
import { languageForFile, parseLanguageFlag, VALID_LANGUAGE_FLAG_LIST } from "../language";
import { canonicalRoot, repoRootFor, validateExplicitRoot } from "../paths";
import { discoverWorkspaceLanguages } from "../projectPool";
import {
  EXIT_OK,
  EXIT_REFUSAL,
  type CliEnvelope,
  type CliErrorCode,
} from "../protocol";
import { isToolchainMissingError } from "../roslynDiscovery";

export interface FindOptions {
  queries: string[];
  lang?: string;
  kind?: string;
  file?: string;
  maxResults: number;
  budget: number;
  root?: string;
  waitReadyMs: number;
  noWait: boolean;
  processStartMs?: number;
}

export interface FindOutcome {
  exitCode: number;
  envelope: CliEnvelope<FindResult | BatchFindResult>;
  text: string;
}

type DaemonFindSingleReply =
  | { status: "ok"; result: FindResult; warnings?: string[] }
  | { status: "not-found"; message: string; warnings?: string[] }
  | { status: "unsupported-language"; message: string }
  | { warming: true; languageId: string; projectRoot: string };

type DaemonFindBatchReply =
  | {
      status: "ok";
      items: BatchFindItem[];
      anyOk?: boolean;
      truncated?: boolean;
      omittedCount?: number;
      warnings?: string[];
    }
  | { status: "unsupported-language"; message: string }
  | { warming: true; languageId: string; projectRoot: string };

function failure(
  workspaceRoot: string,
  started: number,
  processStartMs: number | undefined,
  code: CliErrorCode,
  message: string,
  details?: unknown,
  warnings?: string[],
): FindOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: `${code}: ${message}`,
    envelope: {
      ok: false,
      command: "find",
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

export function buildBatchFindOutcome(params: {
  items: readonly BatchFindItem[];
  workspaceRoot: string;
  started: number;
  processStartMs?: number;
  warnings?: string[];
  anyOk?: boolean;
  truncated?: boolean;
  omittedCount?: number;
}): FindOutcome {
  const { items, workspaceRoot, started, processStartMs, warnings, truncated, omittedCount } = params;
  const hasOmitted = omittedCount !== undefined && omittedCount > 0;
  const text = formatBatchFindText(items, workspaceRoot, hasOmitted ? omittedCount : 0);
  const anyOk = params.anyOk === true || items.some((item) => item.ok);
  const batchResult: BatchFindResult = {
    batch: true,
    results: [...items],
    ...(truncated === true ? { truncated: true } : {}),
    ...(hasOmitted ? { omittedCount } : {}),
  };
  const meta = {
    workspaceRoot,
    ...(processStartMs !== undefined ? { coldStartMs: Math.max(0, started - processStartMs) } : {}),
    queryMs: Date.now() - started,
    warnings: warnings ?? [],
  };

  if (anyOk) {
    return {
      exitCode: EXIT_OK,
      text,
      envelope: {
        ok: true,
        command: "find",
        result: batchResult,
        meta,
      },
    };
  }

  const firstCode: CliErrorCode = items[0]?.error?.code ?? "not-found";
  const totalQueries = items.length + (hasOmitted ? omittedCount : 0);
  return {
    exitCode: EXIT_REFUSAL,
    text,
    envelope: {
      ok: false,
      command: "find",
      result: batchResult,
      error: {
        code: firstCode,
        message: `all ${totalQueries} find queries failed`,
        details: batchResult,
      },
      meta,
    },
  };
}

export async function runFind(opts: FindOptions): Promise<FindOutcome> {
  const started = Date.now();
  const cwdRoot = canonicalRoot(process.cwd());
  const explicitRoot = opts.root !== undefined ? canonicalRoot(opts.root) : undefined;
  let workspaceRoot = explicitRoot ?? repoRootFor(cwdRoot, cwdRoot);

  if (!Array.isArray(opts.queries) || opts.queries.length === 0) {
    return failure(workspaceRoot, started, opts.processStartMs, "usage", "find needs at least one symbol query");
  }
  if (opts.queries.some((q) => typeof q !== "string" || q.trim().length === 0)) {
    return failure(workspaceRoot, started, opts.processStartMs, "usage", "find query must not be empty");
  }
  if (!Number.isInteger(opts.maxResults) || opts.maxResults < 1) {
    return failure(workspaceRoot, started, opts.processStartMs, "usage", "--max-results must be a positive integer");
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

  let kindList: string[] | undefined;
  if (opts.kind !== undefined) {
    const parsedKinds = parseFindKindFilter(opts.kind);
    if (!parsedKinds.ok) {
      return failure(workspaceRoot, started, opts.processStartMs, "usage", parsedKinds.message);
    }
    kindList = [...parsedKinds.kinds];
  }

  if (opts.root !== undefined) {
    const rootCheck = validateExplicitRoot(opts.root);
    if (!rootCheck.ok) {
      return failure(workspaceRoot, started, opts.processStartMs, "not-found", rootCheck.message);
    }
    workspaceRoot = rootCheck.canonical;
  }

  // Short-circuit before spawning c80d when neither `--lang` nor `--file` names
  // a language, no supported workspace manifest exists under `workspaceRoot`,
  // AND no warm `c80d` daemon is already running for this workspace.
  if (
    normalizedLang === undefined &&
    (opts.file === undefined || languageForFile(opts.file.trim().replace(/\\/g, "/")) === undefined)
  ) {
    const discovered = discoverWorkspaceLanguages(workspaceRoot);
    if (discovered.length === 0 && !(await isDaemonRunning(workspaceRoot))) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "unsupported-language",
        `no supported language project found under ${workspaceRoot}`,
      );
    }
  }

  const maxResults = opts.maxResults ?? DEFAULT_FIND_MAX_RESULTS;
  const budget = opts.budget ?? DEFAULT_FIND_BUDGET;
  const timeoutMs = opts.noWait ? 30_000 : Math.max(120_000, opts.waitReadyMs + 30_000);

  try {
    if (opts.queries.length === 1) {
      const query = opts.queries[0].trim();
      const reply = (await requestWithRetry(
        workspaceRoot,
        "find",
        {
          query,
          workspaceRoot,
          ...(normalizedLang !== undefined ? { languageId: normalizedLang } : {}),
          ...(kindList !== undefined ? { kindFilter: kindList } : {}),
          ...(opts.file !== undefined ? { fileFilter: opts.file } : {}),
          maxResults,
          budget,
          waitReadyMs: opts.waitReadyMs,
          noWait: opts.noWait,
        },
        timeoutMs,
      )) as DaemonFindSingleReply;

      if ("warming" in reply) {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "warming",
          `the ${reply.languageId} extractor is still warming; retry, or allow --wait-ready`,
          { languageId: reply.languageId, projectRoot: reply.projectRoot },
        );
      }
      if (reply.status === "unsupported-language") {
        return failure(workspaceRoot, started, opts.processStartMs, "unsupported-language", reply.message);
      }
      if (reply.status === "not-found") {
        return failure(
          workspaceRoot,
          started,
          opts.processStartMs,
          "not-found",
          reply.message,
          undefined,
          reply.warnings,
        );
      }

      const result = reply.result;
      return {
        exitCode: EXIT_OK,
        text: formatFindText(result, workspaceRoot),
        envelope: {
          ok: true,
          command: "find",
          result,
          meta: {
            workspaceRoot,
            languageId: result.languageId,
            ...(opts.processStartMs !== undefined ? { coldStartMs: Math.max(0, started - opts.processStartMs) } : {}),
            queryMs: Date.now() - started,
            warnings: reply.warnings ?? [],
          },
        },
      };
    }

    const reply = (await requestWithRetry(
      workspaceRoot,
      "findBatch",
      {
        queries: opts.queries.map((q) => q.trim()),
        workspaceRoot,
        ...(normalizedLang !== undefined ? { languageId: normalizedLang } : {}),
        ...(kindList !== undefined ? { kindFilter: kindList } : {}),
        ...(opts.file !== undefined ? { fileFilter: opts.file } : {}),
        maxResults,
        budget,
        waitReadyMs: opts.waitReadyMs,
        noWait: opts.noWait,
      },
      timeoutMs,
    )) as DaemonFindBatchReply;

    if ("warming" in reply) {
      return failure(
        workspaceRoot,
        started,
        opts.processStartMs,
        "warming",
        `the ${reply.languageId} extractor is still warming; retry, or allow --wait-ready`,
        { languageId: reply.languageId, projectRoot: reply.projectRoot },
      );
    }
    if (reply.status === "unsupported-language") {
      return failure(workspaceRoot, started, opts.processStartMs, "unsupported-language", reply.message);
    }

    return buildBatchFindOutcome({
      items: Array.isArray(reply.items) ? reply.items : [],
      workspaceRoot,
      started,
      processStartMs: opts.processStartMs,
      warnings: reply.warnings,
      anyOk: reply.anyOk,
      truncated: reply.truncated,
      omittedCount: reply.omittedCount,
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
