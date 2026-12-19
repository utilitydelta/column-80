/**
 * The supervisor's wire protocol (session-v97 M2b, m2-surface.md "M2b" + D1):
 * newline-delimited JSON over one per-user socket. A window names a catalogue
 * row id and an autocomplete flag, never an argv, a path or a URL; the
 * supervisor resolves the row against its own compiled-in catalogue and store.
 *
 * Every request may carry a numeric `id`. The supervisor echoes it on the one
 * event that answers that request (`ready` or `error` for `ensure`, `down` for
 * `stop`, `status` for `status`, `hello` for `hello`), so a client can match
 * replies. When that event is also broadcast (a start's `ready` or `error`),
 * the requester gets only its own copy, with the `id`; the others get it bare.
 */

/** A request's `id`, echoed as-is on the event that answers it. */
export type RequestId = number | string;

/** This build's protocol version. Bump on any change a peer must understand. */
export const PROTO = 1;
/** The protocol versions this build's client can talk to. */
export const SUPPORTED_PROTOS: readonly number[] = [1];

/** What a window asks to have running: a catalogue row and the FIM server beside it. */
export interface ManagedSetup {
  rowId: string;
  autocomplete: boolean;
}

/** `attach` uses whatever is running, or starts `setup` when nothing is;
 *  `switch` (the setup command only) replaces a running setup that differs. */
export type EnsureMode = "attach" | "switch";

export type WindowMessage =
  /** `store`: the window's resolved store dir, compared and never used (E6). */
  | { op: "hello"; proto: number; client: string; store?: string; id?: RequestId }
  | { op: "ensure"; mode: EnsureMode; setup: ManagedSetup; id?: RequestId }
  | { op: "stop"; id?: RequestId }
  | { op: "status"; id?: RequestId };

export interface HelloEvent {
  ev: "hello";
  proto: number;
  version: string;
  /** Set when this supervisor is retiring for a newer protocol: reconnect later. */
  retiring?: boolean;
  id?: RequestId;
}
export interface StartingEvent {
  ev: "starting";
  setup: ManagedSetup;
  gen: number;
}
export interface ReadyEvent {
  ev: "ready";
  genPort: number;
  genPid: number;
  fimPort?: number;
  fimPid?: number;
  setup: ManagedSetup;
  /** Increments with every start, so a window can tell a restart from a repeat. */
  gen: number;
  id?: RequestId;
}
export interface DownEvent {
  ev: "down";
  reason: string;
  gen?: number;
  id?: RequestId;
}
export interface ErrorEvent {
  ev: "error";
  reason: string;
  id?: RequestId;
}
export interface LogEvent {
  ev: "log";
  line: string;
}
export interface StatusEvent {
  ev: "status";
  proto: number;
  version: string;
  pid: number;
  clients: number;
  /** "down": nothing runs because the last start failed or crashed repeatedly,
   *  or the set is being stopped; "idle": nothing asked for, or stopped on request. */
  state: "idle" | "starting" | "ready" | "down";
  setup?: ManagedSetup;
  genPort?: number;
  genPid?: number;
  fimPort?: number;
  fimPid?: number;
  gen: number;
  id?: RequestId;
}

export type SupervisorEvent = HelloEvent | StartingEvent | ReadyEvent | DownEvent | ErrorEvent | LogEvent | StatusEvent;

/** A line longer than this is not a protocol message: the connection is dropped. */
export const MAX_LINE_BYTES = 64 * 1024;

/** Splits a byte stream into JSON messages; malformed lines are skipped. */
export function lineReader(onMessage: (msg: unknown) => void, onOverflow: () => void): (chunk: string) => void {
  let buf = "";
  return (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim() === "") {
        continue;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      onMessage(msg);
    }
    if (buf.length > MAX_LINE_BYTES) {
      buf = "";
      onOverflow();
    }
  };
}

/** The setup in a request, or undefined when it is not exactly `{rowId, autocomplete}`
 *  of the right types. Any other field is dropped, never forwarded. */
export function parseSetup(v: unknown): ManagedSetup | undefined {
  if (v === null || typeof v !== "object") {
    return undefined;
  }
  const s = v as { rowId?: unknown; autocomplete?: unknown };
  if (typeof s.rowId !== "string" || s.rowId === "" || s.rowId.length > 200 || typeof s.autocomplete !== "boolean") {
    return undefined;
  }
  return { rowId: s.rowId, autocomplete: s.autocomplete };
}

export function sameSetup(a: ManagedSetup, b: ManagedSetup): boolean {
  return a.rowId === b.rowId && a.autocomplete === b.autocomplete;
}
