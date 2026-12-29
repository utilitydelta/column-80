/**
 * `c80 warm`, `c80 status`, and `c80 stop`. Thin: every one of them is a
 * daemon request, except that `status` must NOT spawn a daemon.
 */
import { canonicalRoot, repoRootFor, socketPathFor, validateExplicitRoot } from "../paths";
import { extractPermissionError, requestOnce, requestWithRetry, stopDaemon } from "../daemonClient";
import { parseLanguageFlag, VALID_LANGUAGE_FLAG_LIST } from "../language";
import type { DaemonStatus, WarmEntry } from "../protocol";
import type { CliEnvelope } from "../protocol";
import { EXIT_OK, EXIT_REFUSAL } from "../protocol";

export interface DaemonCommandOptions {
  root?: string;
  lang?: string;
  /** Epoch ms at process start, for the cold-start measurement. */
  processStartMs?: number;
}

export interface DaemonOutcome<T> {
  exitCode: number;
  envelope: CliEnvelope<T>;
  text: string;
}

function meta(root: string, started: number, processStartMs?: number) {
  return {
    workspaceRoot: root,
    ...(processStartMs !== undefined ? { coldStartMs: Math.max(0, started - processStartMs) } : {}),
    queryMs: Date.now() - started,
    warnings: [] as string[],
  };
}

export async function runWarm(opts: DaemonCommandOptions): Promise<DaemonOutcome<{ pid: number; socketPath: string; warming: WarmEntry[] }>> {
  const fallbackRoot = opts.root !== undefined ? canonicalRoot(opts.root) : repoRootFor(process.cwd());
  const started = Date.now();
  let normalizedLang: string | undefined;
  if (opts.lang !== undefined) {
    normalizedLang = parseLanguageFlag(opts.lang);
    if (normalizedLang === undefined) {
      const message = `invalid --lang '${opts.lang}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`;
      return {
        exitCode: EXIT_REFUSAL,
        text: `usage: ${message}`,
        envelope: {
          ok: false,
          command: "warm",
          error: { code: "usage", message },
          meta: meta(fallbackRoot, started, opts.processStartMs),
        },
      };
    }
  }
  let root = fallbackRoot;
  if (opts.root !== undefined) {
    const rootCheck = validateExplicitRoot(opts.root);
    if (!rootCheck.ok) {
      return {
        exitCode: EXIT_REFUSAL,
        text: `not-found: ${rootCheck.message}`,
        envelope: {
          ok: false,
          command: "warm",
          error: { code: "not-found", message: rootCheck.message },
          meta: meta(fallbackRoot, started, opts.processStartMs),
        },
      };
    }
    root = rootCheck.canonical;
  }
  try {
    const result = (await requestWithRetry(
      root,
      "warm",
      normalizedLang !== undefined ? { languageId: normalizedLang } : undefined,
      30_000,
    )) as { pid: number; socketPath: string; warming: WarmEntry[] };
    const warming = Array.isArray(result?.warming) ? result.warming : [];
    const text = warming.length > 0
      ? warming.map((entry) => `warming ${entry.languageId} ${entry.projectRoot}`).join("\n")
      : `warming nothing (no language project detected under ${root})`;
    return {
      exitCode: EXIT_OK,
      text,
      envelope: { ok: true, command: "warm", result, meta: meta(root, started, opts.processStartMs) },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: EXIT_REFUSAL,
      text: `daemon-error: ${message}`,
      envelope: {
        ok: false,
        command: "warm",
        error: { code: "daemon-error", message },
        meta: meta(root, started, opts.processStartMs),
      },
    };
  }
}

export async function runStatus(opts: DaemonCommandOptions): Promise<DaemonOutcome<DaemonStatus>> {
  const root = opts.root !== undefined ? canonicalRoot(opts.root) : repoRootFor(process.cwd());
  const started = Date.now();
  const socketPath = socketPathFor(root);
  const warnings: string[] = [];
  let result: DaemonStatus;
  let permError: string | undefined;
  try {
    result = (await requestOnce(root, "status", undefined, 5000)) as DaemonStatus;
  } catch (err) {
    permError = extractPermissionError(err);
    if (permError !== undefined) {
      warnings.push(
        `sandbox blocked connecting to c80d socket (${socketPath}): ${permError}; use c80 MCP tools in Antigravity`,
      );
    }
    // Never spawns. A stale or blocked socket is reported as not reachable here.
    result = { running: false, socketPath };
  }
  const text = result.running
    ? `running pid=${result.pid} socket=${result.socketPath} extractors=${(result.extractors ?? []).length}`
    : permError !== undefined
      ? `blocked (${permError}) socket=${socketPath}; use c80 MCP tools in Antigravity`
      : `stopped socket=${socketPath}`;
  return {
    exitCode: EXIT_OK,
    text,
    envelope: {
      ok: true,
      command: "status",
      result,
      meta: { ...meta(root, started, opts.processStartMs), warnings },
    },
  };
}

export async function runStop(opts: DaemonCommandOptions): Promise<DaemonOutcome<{ stopped: boolean }>> {
  const root = opts.root !== undefined ? canonicalRoot(opts.root) : repoRootFor(process.cwd());
  const started = Date.now();
  let wasRunning: boolean;
  try {
    wasRunning = await stopDaemon(root);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      exitCode: EXIT_REFUSAL,
      text: `daemon-error: ${message}`,
      envelope: {
        ok: false,
        command: "stop",
        error: { code: "daemon-error", message },
        meta: meta(root, started, opts.processStartMs),
      },
    };
  }
  const result = { stopped: true };
  return {
    exitCode: EXIT_OK,
    text: wasRunning ? `stopped ${root}` : `already stopped ${root}`,
    envelope: { ok: true, command: "stop", result, meta: meta(root, started, opts.processStartMs) },
  };
}
