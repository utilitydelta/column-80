// Where function generation and FIM go while a managed setup is recorded
// (session-v97 M2c, m2-surface.md F1 and F6). Pure: the VS Code layer holds the
// record (globalState) and the supervisor's latest `ready`, and asks this file
// what they mean. No `vscode`, no I/O.
//
// A record means the user ratified a managed setup with "Set it up for me"
// (goal Invariant 3, G17). While it exists, the settings' `localApiBase` is not
// read: fn-gen talks to the supervisor's generation server, FIM to its FIM
// server, both on 127.0.0.1 at the ports the supervisor announced.

import type { FimGenerateFn, FimGenerateParams, FimGenerateResult } from "./ollama";

/** globalState `column80.managedSetup`: what the user set up. */
export interface ManagedRecord {
  rowId: string;
  autocomplete: boolean;
  /** ISO time the setup succeeded. */
  at: string;
}

export const MANAGED_RECORD_KEY = "column80.managedSetup";

/** How long a fn-gen or FIM request waits for a loading server before it is
 *  refused (goal M2 "Later launches": ~20 s on llama-server). */
export const LOADING_WAIT_MS = 20_000;

export type ManagedRouteState =
  | { state: "none" }
  | { state: "loading" }
  | { state: "ready"; fnGenApiBase: string; fimApiBase?: string };

/** None without a record; loading with a record and no `ready`; ready gives the
 *  loopback bases. The FIM base is present only when the record runs
 *  autocomplete and the supervisor announced a FIM port. */
export function managedRoute(
  record: ManagedRecord | undefined,
  ready: { genPort: number; fimPort?: number } | undefined,
): ManagedRouteState {
  if (record === undefined) {
    return { state: "none" };
  }
  if (ready === undefined) {
    return { state: "loading" };
  }
  const fimApiBase =
    record.autocomplete && ready.fimPort !== undefined ? `http://127.0.0.1:${ready.fimPort}` : undefined;
  return {
    state: "ready",
    fnGenApiBase: `http://127.0.0.1:${ready.genPort}/v1`,
    ...(fimApiBase !== undefined ? { fimApiBase } : {}),
  };
}

/** True when `v` is a well-formed record (globalState can hold anything a
 *  previous build or a hand edit left there). */
export function isManagedRecord(v: unknown): v is ManagedRecord {
  if (v === null || typeof v !== "object") {
    return false;
  }
  const r = v as Record<string, unknown>;
  return typeof r.rowId === "string" && r.rowId !== "" && typeof r.autocomplete === "boolean" && typeof r.at === "string";
}

/** The wording a request gets when the managed server did not become ready in
 *  the bounded wait. */
export const MANAGED_NOT_READY = "the model server is still loading";

/**
 * The managed FIM transport behind the existing `FimGenerateFn` seam: waits for
 * a loading server up to `waitMs` (or the request's own abort), then sends the
 * request to the announced FIM base with `infill` (llama-server `/infill`).
 * A route with no FIM base after the wait refuses with `MANAGED_NOT_READY`.
 */
export function managedFimGenerate(deps: {
  route: () => ManagedRouteState;
  waitReady: (ms: number, signal?: AbortSignal) => Promise<void>;
  infill: FimGenerateFn;
  waitMs?: number;
}): FimGenerateFn {
  return async (params: FimGenerateParams): Promise<FimGenerateResult> => {
    let route = deps.route();
    if (route.state === "loading") {
      await deps.waitReady(deps.waitMs ?? LOADING_WAIT_MS, params.signal);
      route = deps.route();
    }
    if (route.state !== "ready" || route.fimApiBase === undefined) {
      throw new Error(MANAGED_NOT_READY);
    }
    return deps.infill({ ...params, apiBase: route.fimApiBase });
  };
}
