/**
 * `c80 stats` — query and optionally reset the per-repo `c80d` daemon's
 * in-memory usage statistics, plus the non-spawning `tryRecordStat` client
 * hook used by recorded CLI verbs.
 *
 * Neither path ever spawns `c80d`, starts an LSP extractor, or writes stats
 * to disk.
 */
import { extractPermissionError, peekSocketPathFor, requestOnce } from "../daemonClient";
import { canonicalRoot, repoRootFor } from "../paths";
import { EXIT_OK, EXIT_REFUSAL, type CliEnvelope } from "../protocol";
import {
  emptyStoppedStatsResult,
  normalizeActorFilter,
  parseSinceArg,
  type ActorStatBucket,
  type StatBucket,
  type StatEvent,
  type StatEventInput,
  type StatsResult,
} from "../statsCore";

const RECORD_STAT_TIMEOUT_MS = 250;
const QUERY_STATS_TIMEOUT_MS = 2_000;

export interface StatsOptions {
  root?: string;
  actor?: string;
  since?: string;
  recent?: number;
  reset?: boolean;
  processStartMs?: number;
}

export interface StatsOutcome {
  exitCode: number;
  envelope: CliEnvelope<StatsResult>;
  text: string;
}

/** Best-effort non-spawning stat push to a running `c80d`. Swallows all
 *  errors so a stopped or restarting daemon never delays or breaks a command. */
export async function tryRecordStat(repoRoot: string, input: StatEventInput): Promise<void> {
  try {
    await requestOnce(repoRoot, "recordStat", input, RECORD_STAT_TIMEOUT_MS);
  } catch {
    // Daemon is stopped or busy; never spawn or surface stat-recording errors.
  }
}

function meta(root: string, started: number, processStartMs?: number) {
  return {
    workspaceRoot: root,
    ...(processStartMs !== undefined ? { coldStartMs: Math.max(0, started - processStartMs) } : {}),
    queryMs: Date.now() - started,
    warnings: [] as string[],
  };
}

function usageFailure(root: string, started: number, processStartMs: number | undefined, message: string): StatsOutcome {
  return {
    exitCode: EXIT_REFUSAL,
    text: message,
    envelope: {
      ok: false,
      command: "stats",
      error: { code: "usage", message },
      meta: meta(root, started, processStartMs),
    },
  };
}

function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  if (safe < 1_000) {
    return `${safe}ms`;
  }
  if (safe < 60_000) {
    return `${(safe / 1_000).toFixed(1)}s`;
  }
  const totalSec = Math.floor(safe / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return `${mins}m${secs}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${remMins}m`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1_024) {
    return `${bytes} B`;
  }
  if (bytes < 1_024 * 1_024) {
    return `${(bytes / 1_024).toFixed(1)} KB`;
  }
  return `${(bytes / (1_024 * 1_024)).toFixed(2)} MB`;
}

function estTokens(bytes: number): number {
  return bytes > 0 ? Math.ceil(bytes / 4) : 0;
}

function avgMs(totalMs: number, calls: number): number {
  return calls > 0 ? Math.round(totalMs / calls) : 0;
}

function sortBuckets<T extends StatBucket>(record: Record<string, T>): Array<[string, T]> {
  return Object.entries(record).sort(([nameA, a], [nameB, b]) => {
    if (b.calls !== a.calls) {
      return b.calls - a.calls;
    }
    return nameA.localeCompare(nameB);
  });
}

function formatActorCommands(byCommand: Record<string, number>): string {
  return Object.entries(byCommand)
    .sort(([cmdA, countA], [cmdB, countB]) => {
      if (countB !== countA) {
        return countB - countA;
      }
      return cmdA.localeCompare(cmdB);
    })
    .map(([cmd, count]) => `${cmd}:${count}`)
    .join(", ");
}

function formatEventLine(ev: StatEvent): string {
  let iso = "";
  try {
    iso = new Date(ev.ts).toISOString();
  } catch {
    iso = String(ev.ts);
  }
  const status =
    ev.exitCode === 1
      ? "diag(1)"
      : ev.exitCode === 0 && ev.ok
        ? "ok(0)"
        : ev.errorCode !== undefined
          ? `err(${ev.errorCode})`
          : `err(${ev.exitCode})`;
  const parts = [
    iso,
    `[${ev.actor}]`,
    ev.command,
    status,
    `${ev.outBytes}B${ev.shellCapExceeded ? " >10KB" : ""}`,
    `${Math.round(ev.queryMs)}ms`,
  ];
  if (ev.languageId !== undefined) {
    parts.push(ev.languageId);
  }
  if (ev.batchCount > 1) {
    parts.push(`batch=${ev.batchCount}`);
  }
  if (ev.target !== undefined) {
    parts.push(ev.target);
  }
  return `  ${parts.join(" ")}`;
}

/** Format a `StatsResult` into a compact, scannable plain-text report. */
export function formatStatsText(result: StatsResult): string {
  if (!result.running) {
    return `stopped socket=${result.socketPath} (no in-memory session stats)`;
  }

  const headerParts = ["running"];
  if (result.pid !== undefined) {
    headerParts.push(`pid=${result.pid}`);
  }
  if (result.uptimeMs !== undefined) {
    headerParts.push(`uptime=${formatDuration(result.uptimeMs)}`);
  }
  if (result.statsSince !== undefined) {
    headerParts.push(`since=${result.statsSince}`);
  }
  if (result.reset === true) {
    // Key-value rather than a bracketed lower-case tag: the repo channel-tag
    // scan pins a tight emitter bound across `src/` (mirrors
    // `src/cli/c80d.ts:74-75`), and CLI text output is not a product channel line.
    headerParts.push("reset=true");
  }

  const lines: string[] = [headerParts.join(" ")];
  const droppedSuffix = result.droppedEvents > 0 ? ` (dropped: ${result.droppedEvents})` : "";
  lines.push(
    `totals: ${result.totalCalls} calls (${result.okCalls} ok, ${result.diagnosticsCalls} diag, ${result.errorCalls} err)` +
      ` | out: ${formatBytes(result.totalOutputBytes)} (~${estTokens(result.totalOutputBytes)} tok)` +
      ` | >10KB: ${result.shellTruncatedCalls}` +
      ` | avg: ${avgMs(result.totalQueryMs, result.totalCalls)}ms` +
      ` | retained: ${result.retainedEvents}/${result.maxEvents}${droppedSuffix}`,
  );

  const actorRows = sortBuckets<ActorStatBucket>(result.byActor);
  if (actorRows.length > 0) {
    lines.push("");
    lines.push("actors:");
    const labelWidth = Math.min(36, Math.max(8, ...actorRows.map(([name]) => name.length)));
    for (const [name, bucket] of actorRows) {
      const verbs = formatActorCommands(bucket.byCommand);
      lines.push(
        `  ${name.padEnd(labelWidth)}  ${bucket.calls} calls (${bucket.okCalls} ok, ${bucket.diagnosticsCalls} diag, ${bucket.errorCalls} err)` +
          ` | ${formatBytes(bucket.totalOutputBytes)} (~${estTokens(bucket.totalOutputBytes)} tok)` +
          ` | ${verbs}`,
      );
    }
  }

  const commandRows = sortBuckets<StatBucket>(result.byCommand);
  if (commandRows.length > 0) {
    lines.push("");
    lines.push("commands:");
    const labelWidth = Math.max(8, ...commandRows.map(([name]) => name.length));
    for (const [name, bucket] of commandRows) {
      lines.push(
        `  ${name.padEnd(labelWidth)}  ${bucket.calls} calls (${bucket.okCalls} ok, ${bucket.diagnosticsCalls} diag, ${bucket.errorCalls} err)` +
          ` | ${formatBytes(bucket.totalOutputBytes)} (~${estTokens(bucket.totalOutputBytes)} tok)` +
          ` | >10KB: ${bucket.shellTruncatedCalls}` +
          ` | avg: ${avgMs(bucket.totalQueryMs, bucket.calls)}ms`,
      );
    }
  }

  const languageRows = sortBuckets<StatBucket>(result.byLanguage);
  if (languageRows.length > 0) {
    lines.push("");
    lines.push("languages:");
    const labelWidth = Math.max(10, ...languageRows.map(([name]) => name.length));
    for (const [name, bucket] of languageRows) {
      lines.push(
        `  ${name.padEnd(labelWidth)}  ${bucket.calls} calls (${bucket.okCalls} ok, ${bucket.diagnosticsCalls} diag, ${bucket.errorCalls} err)` +
          ` | ${formatBytes(bucket.totalOutputBytes)} (~${estTokens(bucket.totalOutputBytes)} tok)`,
      );
    }
  }

  const errorRows = Object.entries(result.byErrorCode).sort(([codeA, countA], [codeB, countB]) => {
    if (countB !== countA) {
      return countB - countA;
    }
    return codeA.localeCompare(codeB);
  });
  if (errorRows.length > 0) {
    lines.push("");
    lines.push("errors:");
    for (const [code, count] of errorRows) {
      lines.push(`  ${code}: ${count}`);
    }
  }

  if (result.recent !== undefined && result.recent.length > 0) {
    lines.push("");
    lines.push(`recent (${result.recent.length}):`);
    for (const ev of result.recent) {
      lines.push(formatEventLine(ev));
    }
  }

  return lines.join("\n");
}

export async function runStats(opts: StatsOptions): Promise<StatsOutcome> {
  const root = opts.root !== undefined ? canonicalRoot(opts.root) : repoRootFor(process.cwd());
  const started = Date.now();

  let actorFilter: string | undefined;
  if (opts.actor !== undefined) {
    const normalized = normalizeActorFilter(opts.actor);
    if (normalized === undefined) {
      return usageFailure(root, started, opts.processStartMs, "--actor must not be empty");
    }
    actorFilter = normalized;
  }

  let sinceMs: number | undefined;
  if (opts.since !== undefined) {
    const parsed = parseSinceArg(opts.since);
    if (parsed === null) {
      return usageFailure(
        root,
        started,
        opts.processStartMs,
        `invalid --since value '${opts.since}'; expected duration (e.g. 30m, 2h, 90s, 1d) or ISO-8601 timestamp`,
      );
    }
    sinceMs = parsed;
  }

  if (opts.recent !== undefined && (!Number.isInteger(opts.recent) || opts.recent < 0)) {
    return usageFailure(root, started, opts.processStartMs, "--recent must be a non-negative integer");
  }

  const socketPath = peekSocketPathFor(root);
  const rpcParams: Record<string, unknown> = {};
  if (actorFilter !== undefined) {
    rpcParams.actor = actorFilter;
  }
  if (sinceMs !== undefined) {
    rpcParams.sinceMs = sinceMs;
  }
  if (opts.recent !== undefined && opts.recent > 0) {
    rpcParams.recent = opts.recent;
  }
  if (opts.reset === true) {
    rpcParams.reset = true;
  }

  let result: StatsResult;
  const warnings: string[] = [];
  let permError: string | undefined;
  try {
    result = (await requestOnce(root, "stats", rpcParams, QUERY_STATS_TIMEOUT_MS)) as StatsResult;
  } catch (err) {
    permError = extractPermissionError(err);
    if (permError !== undefined) {
      warnings.push(
        `sandbox blocked connecting to c80d socket (${socketPath}): ${permError}; use c80 MCP tools in Antigravity`,
      );
    }
    // Never spawns. Report stopped cleanly when no live daemon answers.
    result = emptyStoppedStatsResult(socketPath);
  }

  const text =
    permError !== undefined
      ? `blocked (${permError}) socket=${socketPath}; use c80 MCP tools in Antigravity\n${formatStatsText(result)}`
      : formatStatsText(result);

  return {
    exitCode: EXIT_OK,
    text,
    envelope: {
      ok: true,
      command: "stats",
      result,
      meta: { ...meta(root, started, opts.processStartMs), warnings },
    },
  };
}
