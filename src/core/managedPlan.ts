// What "Set it up for me" on a managed option will fetch, and the sentences it
// says about it (session-v97 M2c, m2-surface.md F4, F5, F10). The VS Code layer
// asks, shows and acts; the decisions are here, headless. Reads the store with
// `stat` only: no request, no hash, no write.

import { stat } from "node:fs/promises";
import * as os from "node:os";
import { FIM_ROW, artifactsFor, llamaRuntimeArtifacts } from "./catalogue";
import type { Artifact, CatalogueRow } from "./catalogue";
import { objectPath, ollamaBlobCandidates, runtimeDir } from "./store";
import type { SetupJournal, collectGarbage, register, unregister } from "./store";
import type { ReadyEvent } from "./supervisor/protocol";
import { escapeBreaks } from "./errorBound";

const GIB = 1024 * 1024 * 1024;
/** The rate the confirm states the time at (F4). */
export const CONFIRM_RATE_BYTES_PER_SEC = 10_000_000;

export interface ManagedPlan {
  /** The runtime archives (binary, then cudart): `installRuntime`. */
  runtime: Artifact[];
  /** The row's own artifacts (weights, draft): `downloadArtifact` each. */
  artifacts: Artifact[];
  /** The FIM model, with autocomplete: `installFim`. */
  fim?: Artifact;
  /** Every sha256 the row uses on this platform: what `register` records (C7). */
  objects: string[];
  /** The artifacts not already in the store (or, for FIM, in a local Ollama). */
  missing: Artifact[];
  /** Bytes still to fetch per missing sha256: the size less a resumable
   *  `.partial` (F15). */
  remaining: Record<string, number>;
  /** Bytes still to download (F10: present objects and a reusable local Ollama
   *  FIM blob count 0; F15: a resumable `.partial` counts what is left). */
  downloadBytes: number;
}

async function sizeOf(p: string): Promise<number | undefined> {
  try {
    const s = await stat(p);
    return s.isFile() ? s.size : undefined;
  } catch {
    return undefined;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export interface PlanOpts {
  /** Where a local Ollama's FIM blob may be (default `ollamaBlobCandidates`). */
  ollamaBlobs?: string[];
}

/** The plan for `row` (with or without autocomplete) on `platformKey`, against
 *  what `storeDir` already holds. A present object counts by name and size; the
 *  download step verifies its sha256 before trusting it. */
export async function planManagedSetup(
  storeDir: string,
  row: CatalogueRow,
  autocomplete: boolean,
  platformKey: string,
  opts: PlanOpts = {},
): Promise<ManagedPlan> {
  const runtimeShas = new Set(llamaRuntimeArtifacts(platformKey).map((a) => a.sha256));
  const all = artifactsFor(row, platformKey);
  const runtime = all.filter((a) => runtimeShas.has(a.sha256));
  const artifacts = all.filter((a) => !runtimeShas.has(a.sha256));
  const fim = autocomplete ? FIM_ROW.artifact : undefined;
  const objects = [...new Set([...runtime, ...artifacts, ...(fim ? [fim] : [])].map((a) => a.sha256))];

  const missing: Artifact[] = [];
  for (const a of runtime) {
    // An extracted runtime needs no archive.
    if (!(await isDir(runtimeDir(storeDir, a.sha256))) && (await sizeOf(objectPath(storeDir, a.sha256))) !== a.sizeBytes) {
      missing.push(a);
    }
  }
  for (const a of artifacts) {
    if ((await sizeOf(objectPath(storeDir, a.sha256))) !== a.sizeBytes) {
      missing.push(a);
    }
  }
  if (fim !== undefined && (await sizeOf(objectPath(storeDir, fim.sha256))) !== fim.sizeBytes) {
    const blobs = opts.ollamaBlobs ?? ollamaBlobCandidates(process.env, os.homedir(), process.platform, fim.sha256);
    let local = false;
    for (const b of blobs) {
      if ((await sizeOf(b)) === fim.sizeBytes) {
        local = true;
        break;
      }
    }
    if (!local) {
      missing.push(fim);
    }
  }
  // F15: the store resumes a `.partial` with a Range request, so only the rest
  // is downloaded (one bigger than the pin is discarded: sizeBytes again).
  const remaining: Record<string, number> = {};
  for (const a of missing) {
    const part = (await sizeOf(`${objectPath(storeDir, a.sha256)}.partial`)) ?? 0;
    remaining[a.sha256] = part > a.sizeBytes ? a.sizeBytes : a.sizeBytes - Math.min(part, a.sizeBytes);
  }
  const downloadBytes = missing.reduce((n, a) => n + remaining[a.sha256], 0);
  return { runtime, artifacts, ...(fim ? { fim } : {}), objects, missing, remaining, downloadBytes };
}

/** GB as the surface says it: 10^9 bytes, one decimal (F10). */
export function gb(bytes: number): string {
  return (bytes / 1e9).toFixed(1);
}

/** Minutes at `CONFIRM_RATE_BYTES_PER_SEC`, at least 1. */
export function minutesAt10MBs(bytes: number): number {
  return Math.max(1, Math.round(bytes / CONFIRM_RATE_BYTES_PER_SEC / 60));
}

/** True when `free` cannot hold the download plus 1 GiB (the store's own disk
 *  rule, checked again before any request). Unknown free space passes. */
export function diskTooSmall(free: number | undefined, need: number): boolean {
  return free !== undefined && free < need + GIB;
}

/** The download plus the 1 GiB slack the store requires. */
export function diskNeed(need: number): number {
  return need + GIB;
}

/** F4's modal confirm. With nothing to download it says so, without the
 *  hosts, free disk and minutes. */
export function confirmText(row: CatalogueRow, plan: ManagedPlan, free: number | undefined): string {
  if (plan.downloadBytes <= 0) {
    return `Set up ${row.name}? Nothing to download.`;
  }
  const freeText = free === undefined ? "unknown" : `${gb(free)} GB`;
  return (
    `Set up ${row.name}? Downloads ${gb(plan.downloadBytes)} GB from ${row.hosts.join(", ")}. ` +
    `Free disk: ${freeText}. About ${minutesAt10MBs(plan.downloadBytes)} min at 10 MB/s.`
  );
}

/** The chosen variant's own measured tok/s (F10): `fim.tokS` with autocomplete,
 *  else `measured.tokS`; undefined for an estimate. */
export function measuredTokS(row: CatalogueRow, autocomplete: boolean): number | undefined {
  if (row.measured === undefined) {
    return undefined;
  }
  return autocomplete ? row.fim?.tokS : row.measured.tokS;
}

/** F5: the done message. `belowMeasured` appends the slower-than-measured
 *  sentence (the caller adds Keep it / Step down). */
export function doneText(row: CatalogueRow, autocomplete: boolean, tokS: number | undefined, belowMeasured: boolean): string {
  const measured = measuredTokS(row, autocomplete);
  const here = tokS === undefined ? "unknown" : String(Math.round(tokS * 10) / 10);
  const reference = measured === undefined ? "" : ` (${measured} on an RTX 5080)`;
  return `${row.name} is ready: ${here} tok/s on this machine${reference}.${belowMeasured ? " That is slower than measured." : ""}`;
}

// ---- F14: a leftover setup journal ------------------------------------------

/** The supervisor calls a journal rollback makes. */
export interface JournalSession {
  ensure(setup: { rowId: string; autocomplete: boolean }, mode: "attach" | "switch"): Promise<ReadyEvent>;
  stop(): Promise<unknown>;
  status(): Promise<{ state: string; setup?: { rowId: string; autocomplete: boolean } }>;
}

export interface JournalRollbackDeps {
  register: typeof register;
  unregister: typeof unregister;
  collectGarbage: typeof collectGarbage;
  /** The supervisor, opened only when the rollback needs it. Must never spawn
   *  one: a running supervisor or none (`connectExisting`). */
  session: () => Promise<JournalSession>;
  /** The journal editor's record file, to tell a finished setup from a broken one. */
  record?: { rowId: string; autocomplete: boolean; at: string };
  log: (line: string) => void;
}

export interface JournalRollback {
  /** The setup was finished (its record written after the journal): nothing
   *  was rolled back. */
  finished: boolean;
  /** `from` runs again. */
  restored?: ReadyEvent;
  /** `ensure(from)` failed: why. */
  restoreFailed?: string;
  /** `to` was running and was stopped. */
  stopped: boolean;
}

const sameSetup = (a: { rowId: string; autocomplete: boolean } | undefined, b: { rowId: string; autocomplete: boolean } | undefined): boolean =>
  a !== undefined && b !== undefined && a.rowId === b.rowId && a.autocomplete === b.autocomplete;

/** F14: a setup that died with its window is rolled back exactly like a
 *  failure: the supervisor goes back to `from` (or `to` stops), the journal
 *  editor's registration of the row goes back to `prior` (or goes), and garbage
 *  collection runs. Touches no other editor's registration and no other row.
 *  The caller holds the setup lock and deletes the journal after. */
export async function rollBackJournal(storeDir: string, j: SetupJournal, deps: JournalRollbackDeps): Promise<JournalRollback> {
  const log = deps.log;
  const tag = `editor=${j.editorId} row=${j.rowId} to=${j.to.rowId}/${j.to.autocomplete ? "on" : "off"}`;
  if (deps.record !== undefined && sameSetup(deps.record, j.to) && deps.record.at >= j.at) {
    log(`[setup] managed journal ${tag}: the setup finished (its record is written); nothing to roll back`);
    return { finished: true, stopped: false };
  }
  log(`[setup] managed journal ${tag} from=${j.from ? `${j.from.rowId}/${j.from.autocomplete ? "on" : "off"}` : "none"}: rolling back an unfinished setup`);
  const out: JournalRollback = { finished: false, stopped: false };
  // A first setup that never reached `ensure` ran nothing: the supervisor is
  // not contacted at all.
  const needsSupervisor = j.from !== undefined || j.ensureSent !== false;
  if (!needsSupervisor) {
    log(`[setup] managed journal ${tag}: ensure was never sent; the model server is not contacted`);
  } else {
    try {
      const s = await deps.session();
      if (j.from !== undefined) {
        try {
          out.restored = await s.ensure(j.from, "switch");
          log(`[setup] managed restored ${j.from.rowId}`);
        } catch (err) {
          out.restoreFailed = err instanceof Error ? err.message : String(err);
          log(`[setup] managed restore failed: ${escapeBreaks(out.restoreFailed)}`);
        }
      } else {
        const st = await s.status();
        if ((st.state === "ready" || st.state === "starting") && sameSetup(st.setup, j.to)) {
          await s.stop();
          out.stopped = true;
          log(`[setup] managed journal ${tag}: model server stopped`);
        }
      }
    } catch (err) {
      log(`[setup] managed journal ${tag}: supervisor unreachable: ${escapeBreaks(err instanceof Error ? err.message : String(err))}`);
    }
  }
  try {
    if (j.prior !== null) {
      await deps.register(storeDir, j.editorId, j.rowId, j.prior, { log });
    } else {
      await deps.unregister(storeDir, j.editorId, j.rowId, { log });
    }
  } catch (err) {
    log(`[setup] managed journal ${tag}: registration not restored: ${escapeBreaks(String(err))}`);
  }
  try {
    const gc = await deps.collectGarbage(storeDir, { log });
    log(`[setup] managed journal ${tag}: removed ${gc.removed.length} item(s), freed ${gc.freedBytes} bytes`);
  } catch (err) {
    log(`[setup] managed journal ${tag}: garbage collection failed: ${escapeBreaks(String(err))}`);
  }
  return out;
}
