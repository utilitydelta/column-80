/**
 * Pure in-memory session statistics primitives for `c80 stats` and `c80d`.
 *
 * Kept free of filesystem and network I/O so actor attribution, duration
 * parsing, ring-buffer wraparound, and aggregate accounting are deterministic
 * and testable in isolation.
 */

export const MAX_STATS_EVENTS = 50_000;
export const SHELL_CAP_BYTES = 10_240;
export const MAX_ACTOR_LEN = 96;
export const MAX_TARGET_LEN = 160;

export const RECORDED_COMMANDS: ReadonlySet<string> = new Set([
  "find",
  "outline",
  "body",
  "pack",
  "shape",
  "callers",
  "refs",
  "verify",
  "warm",
]);

const ACTOR_ENV_PRIORITY = [
  "C80_AGENT_ID",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
] as const;

const UNIT_MS: Readonly<Record<string, number>> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

// ECMAScript Date valid epoch range is ±8.64e15 ms around 1970-01-01T00:00:00Z.
const MAX_DATE_MS = 8_640_000_000_000_000;

const DURATION_RE = /^(\d+)([smhd])$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;

export interface StatEventInput {
  ts: number;
  actor: string;
  command: string;
  languageId?: string;
  target?: string;
  ok: boolean;
  exitCode: number;
  errorCode?: string;
  queryMs: number;
  outBytes: number;
  batchCount: number;
  truncated: boolean;
  shellCapExceeded: boolean;
}

export interface StatEvent {
  ts: number;
  actor: string;
  command: string;
  languageId?: string;
  target?: string;
  ok: boolean;
  exitCode: number;
  errorCode?: string;
  queryMs: number;
  outBytes: number;
  batchCount: number;
  truncated: boolean;
  shellCapExceeded: boolean;
}

export interface StatBucket {
  calls: number;
  okCalls: number;
  errorCalls: number;
  diagnosticsCalls: number;
  totalOutputBytes: number;
  shellTruncatedCalls: number;
  totalQueryMs: number;
}

export interface ActorStatBucket extends StatBucket {
  byCommand: Record<string, number>;
}

export interface StatsQuery {
  actor?: string;
  sinceMs?: number;
  recent?: number;
}

export interface StatsDaemonMeta {
  running: boolean;
  socketPath: string;
  pid?: number;
  uptimeMs?: number;
}

export interface StatsSnapshot {
  statsSince: string;
  totalCalls: number;
  okCalls: number;
  errorCalls: number;
  diagnosticsCalls: number;
  totalOutputBytes: number;
  shellTruncatedCalls: number;
  totalQueryMs: number;
  droppedEvents: number;
  retainedEvents: number;
  maxEvents: number;
  byCommand: Record<string, StatBucket>;
  byLanguage: Record<string, StatBucket>;
  byActor: Record<string, ActorStatBucket>;
  byErrorCode: Record<string, number>;
  recent?: StatEvent[];
  reset?: boolean;
}

export interface StatsResult {
  running: boolean;
  socketPath: string;
  pid?: number;
  uptimeMs?: number;
  statsSince?: string;
  totalCalls: number;
  okCalls: number;
  errorCalls: number;
  diagnosticsCalls: number;
  totalOutputBytes: number;
  shellTruncatedCalls: number;
  totalQueryMs: number;
  droppedEvents: number;
  retainedEvents: number;
  maxEvents: number;
  byCommand: Record<string, StatBucket>;
  byLanguage: Record<string, StatBucket>;
  byActor: Record<string, ActorStatBucket>;
  byErrorCode: Record<string, number>;
  recent?: StatEvent[];
  reset?: boolean;
}

/** Cap a string to at most `maxLen` UTF-16 code units without splitting a
 *  surrogate pair at the boundary. */
function truncateCodeUnits(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  if (maxLen <= 0) {
    return "";
  }
  let end = maxLen;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function sanitizeSingleLine(raw: string | undefined, maxLen: number, collapseSpaces: boolean): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  let cleaned = raw.replace(CONTROL_CHARS_RE, " ");
  if (collapseSpaces) {
    cleaned = cleaned.replace(/\s+/g, " ");
  }
  cleaned = cleaned.trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  const capped = truncateCodeUnits(cleaned, maxLen).trimEnd();
  return capped.length > 0 ? capped : undefined;
}

/** Normalize an explicit `--actor` filter value using the same sanitization
 *  rules as recorded actors. Returns `undefined` when blank or control-only. */
export function normalizeActorFilter(raw: string | undefined): string | undefined {
  return sanitizeSingleLine(raw, MAX_ACTOR_LEN, false);
}

/** Sanitize an actor identifier (single-line, trimmed, surrogate-safe cap to
 *  `MAX_ACTOR_LEN`), falling back to `"local"` when empty. */
export function sanitizeActor(raw: string | undefined): string {
  return normalizeActorFilter(raw) ?? "local";
}

/** Sanitize an event target summary into a single line capped to
 *  `MAX_TARGET_LEN` UTF-16 code units. Returns `undefined` when empty. */
export function sanitizeTarget(raw: string | undefined): string | undefined {
  return sanitizeSingleLine(raw, MAX_TARGET_LEN, true);
}

/** Resolve the invoking actor identifier with explicit `--actor` taking
 *  precedence over the CLI client environment priority order, falling back to
 *  `"local"`. Must run client-side because `c80d` inherits only the first
 *  spawner's environment. */
export function resolveActorId(
  env: Readonly<Record<string, string | undefined>> = typeof process !== "undefined" ? process.env : {},
  explicitActor?: string,
): string {
  const explicit = normalizeActorFilter(explicitActor);
  if (explicit !== undefined) {
    return explicit;
  }
  for (const key of ACTOR_ENV_PRIORITY) {
    const cleaned = sanitizeSingleLine(env[key], MAX_ACTOR_LEN, false);
    if (cleaned !== undefined) {
      return cleaned;
    }
  }
  return "local";
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

/** Parse a `--since` argument: either a positive-integer relative duration
 *  (`90s`, `30m`, `2h`, `1d`) subtracted from `nowMs`, or a strict ISO-8601
 *  timestamp with timezone (`Z` or `±HH:MM`) and calendar-valid date fields. */
export function parseSinceArg(raw: string, nowMs = Date.now()): number | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const dur = DURATION_RE.exec(trimmed);
  if (dur !== null) {
    if (!Number.isFinite(nowMs)) {
      return null;
    }
    const amount = Number(dur[1]);
    const unitMs = UNIT_MS[dur[2]];
    if (!Number.isSafeInteger(amount) || amount <= 0 || unitMs === undefined) {
      return null;
    }
    const deltaMs = amount * unitMs;
    if (
      !Number.isSafeInteger(deltaMs) ||
      deltaMs <= 0 ||
      Math.floor(deltaMs / unitMs) !== amount ||
      deltaMs > MAX_DATE_MS
    ) {
      return null;
    }
    const cutoff = nowMs - deltaMs;
    if (!Number.isFinite(cutoff) || Math.abs(cutoff) > MAX_DATE_MS) {
      return null;
    }
    return cutoff;
  }

  const iso = ISO_TIMESTAMP_RE.exec(trimmed);
  if (iso === null) {
    return null;
  }

  const year = Number(iso[1]);
  const month = Number(iso[2]);
  const day = Number(iso[3]);
  const hour = Number(iso[4]);
  const minute = Number(iso[5]);
  const second = Number(iso[6]);
  const fracRaw = iso[7];
  const tzFull = iso[8];
  const tzSign = iso[9];
  const tzHour = iso[10] !== undefined ? Number(iso[10]) : 0;
  const tzMinute = iso[11] !== undefined ? Number(iso[11]) : 0;

  if (month < 1 || month > 12) {
    return null;
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  if (tzFull !== "Z" && (tzHour > 23 || tzMinute > 59)) {
    return null;
  }

  const ms = fracRaw !== undefined ? Number(fracRaw.slice(0, 3).padEnd(3, "0")) : 0;
  // Use setUTCFullYear rather than Date.UTC so years 0000-0099 are not shifted into 19xx.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  const utcBaseMs = date.getTime();
  if (
    !Number.isFinite(utcBaseMs) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  let offsetMs = 0;
  if (tzFull !== "Z") {
    const sign = tzSign === "-" ? -1 : 1;
    offsetMs = sign * (tzHour * 60 + tzMinute) * 60_000;
  }
  const epochMs = utcBaseMs - offsetMs;
  return Number.isFinite(epochMs) && Math.abs(epochMs) <= MAX_DATE_MS ? epochMs : null;
}

interface InternalActorBucket extends StatBucket {
  byCommand: Map<string, number>;
}

interface AggregateState {
  totalCalls: number;
  okCalls: number;
  errorCalls: number;
  diagnosticsCalls: number;
  totalOutputBytes: number;
  shellTruncatedCalls: number;
  totalQueryMs: number;
  byCommand: Map<string, StatBucket>;
  byLanguage: Map<string, StatBucket>;
  byActor: Map<string, InternalActorBucket>;
  byErrorCode: Map<string, number>;
}

function createEmptyAggregates(): AggregateState {
  return {
    totalCalls: 0,
    okCalls: 0,
    errorCalls: 0,
    diagnosticsCalls: 0,
    totalOutputBytes: 0,
    shellTruncatedCalls: 0,
    totalQueryMs: 0,
    byCommand: new Map(),
    byLanguage: new Map(),
    byActor: new Map(),
    byErrorCode: new Map(),
  };
}

function createEmptyBucket(): StatBucket {
  return {
    calls: 0,
    okCalls: 0,
    errorCalls: 0,
    diagnosticsCalls: 0,
    totalOutputBytes: 0,
    shellTruncatedCalls: 0,
    totalQueryMs: 0,
  };
}

function addEventToBucket(bucket: StatBucket, ev: StatEvent): void {
  bucket.calls += 1;
  if (ev.exitCode === 1) {
    bucket.diagnosticsCalls += 1;
  } else if (ev.exitCode === 0 && ev.ok) {
    bucket.okCalls += 1;
  } else {
    bucket.errorCalls += 1;
  }
  bucket.totalOutputBytes += ev.outBytes;
  if (ev.shellCapExceeded) {
    bucket.shellTruncatedCalls += 1;
  }
  bucket.totalQueryMs += ev.queryMs;
}

function recordIntoAggregates(state: AggregateState, ev: StatEvent): void {
  state.totalCalls += 1;
  if (ev.exitCode === 1) {
    state.diagnosticsCalls += 1;
  } else if (ev.exitCode === 0 && ev.ok) {
    state.okCalls += 1;
  } else {
    state.errorCalls += 1;
  }
  state.totalOutputBytes += ev.outBytes;
  if (ev.shellCapExceeded) {
    state.shellTruncatedCalls += 1;
  }
  state.totalQueryMs += ev.queryMs;

  let cmdBucket = state.byCommand.get(ev.command);
  if (cmdBucket === undefined) {
    cmdBucket = createEmptyBucket();
    state.byCommand.set(ev.command, cmdBucket);
  }
  addEventToBucket(cmdBucket, ev);

  if (ev.languageId !== undefined && ev.languageId.length > 0) {
    let langBucket = state.byLanguage.get(ev.languageId);
    if (langBucket === undefined) {
      langBucket = createEmptyBucket();
      state.byLanguage.set(ev.languageId, langBucket);
    }
    addEventToBucket(langBucket, ev);
  }

  let actorBucket = state.byActor.get(ev.actor);
  if (actorBucket === undefined) {
    actorBucket = { ...createEmptyBucket(), byCommand: new Map() };
    state.byActor.set(ev.actor, actorBucket);
  }
  addEventToBucket(actorBucket, ev);
  actorBucket.byCommand.set(ev.command, (actorBucket.byCommand.get(ev.command) ?? 0) + 1);

  if (ev.errorCode !== undefined && ev.errorCode.length > 0) {
    state.byErrorCode.set(ev.errorCode, (state.byErrorCode.get(ev.errorCode) ?? 0) + 1);
  }
}

function defineOwnProp<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function materializeBucketMap(map: ReadonlyMap<string, StatBucket>): Record<string, StatBucket> {
  const out: Record<string, StatBucket> = {};
  for (const [k, v] of map.entries()) {
    defineOwnProp(out, k, { ...v });
  }
  return out;
}

function materializeActorMap(map: ReadonlyMap<string, InternalActorBucket>): Record<string, ActorStatBucket> {
  const out: Record<string, ActorStatBucket> = {};
  for (const [k, v] of map.entries()) {
    const byCommand: Record<string, number> = {};
    for (const [cmd, count] of v.byCommand.entries()) {
      defineOwnProp(byCommand, cmd, count);
    }
    defineOwnProp(out, k, {
      calls: v.calls,
      okCalls: v.okCalls,
      errorCalls: v.errorCalls,
      diagnosticsCalls: v.diagnosticsCalls,
      totalOutputBytes: v.totalOutputBytes,
      shellTruncatedCalls: v.shellTruncatedCalls,
      totalQueryMs: v.totalQueryMs,
      byCommand,
    });
  }
  return out;
}

function materializeCountMap(map: ReadonlyMap<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of map.entries()) {
    defineOwnProp(out, k, v);
  }
  return out;
}

function normalizeNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeNonNegInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function normalizeEvent(input: StatEventInput): StatEvent {
  const ts =
    typeof input?.ts === "number" && Number.isFinite(input.ts) && Math.abs(input.ts) <= MAX_DATE_MS
      ? Math.trunc(input.ts)
      : Date.now();
  const actor = sanitizeActor(input?.actor);
  const command = sanitizeSingleLine(input?.command, 64, true) ?? "unknown";
  const languageId = sanitizeSingleLine(input?.languageId, 64, true);
  const target = sanitizeTarget(input?.target);
  const ok = input?.ok === true;
  const exitCode =
    typeof input?.exitCode === "number" && Number.isFinite(input.exitCode)
      ? Math.trunc(input.exitCode)
      : ok
        ? 0
        : 2;
  const errorCode = sanitizeSingleLine(input?.errorCode, 64, true);
  const queryMs = normalizeNonNegNumber(input?.queryMs);
  const outBytes = normalizeNonNegInt(input?.outBytes);
  const batchCount =
    typeof input?.batchCount === "number" && Number.isFinite(input.batchCount) && input.batchCount >= 1
      ? Math.floor(input.batchCount)
      : 1;
  const truncated = input?.truncated === true;
  const shellCapExceeded = outBytes > SHELL_CAP_BYTES;

  return {
    ts,
    actor,
    command,
    ...(languageId !== undefined ? { languageId } : {}),
    ...(target !== undefined ? { target } : {}),
    ok,
    exitCode,
    ...(errorCode !== undefined ? { errorCode } : {}),
    queryMs,
    outBytes,
    batchCount,
    truncated,
    shellCapExceeded,
  };
}

function safeEpochMs(nowMs: number): number {
  return typeof nowMs === "number" && Number.isFinite(nowMs) && Math.abs(nowMs) <= MAX_DATE_MS
    ? Math.trunc(nowMs)
    : Date.now();
}

/** Build the zeroed `StatsResult` returned when `c80d` is stopped. */
export function emptyStoppedStatsResult(socketPath: string): StatsResult {
  return {
    running: false,
    socketPath,
    totalCalls: 0,
    okCalls: 0,
    errorCalls: 0,
    diagnosticsCalls: 0,
    totalOutputBytes: 0,
    shellTruncatedCalls: 0,
    totalQueryMs: 0,
    droppedEvents: 0,
    retainedEvents: 0,
    maxEvents: MAX_STATS_EVENTS,
    byCommand: {},
    byLanguage: {},
    byActor: {},
    byErrorCode: {},
  };
}

/** Bounded in-memory event ring paired with exact monotonic session aggregates. */
export class SessionStatsLog {
  private readonly maxEvents: number;
  private statsSince: string;
  private aggregates: AggregateState;
  private ring: StatEvent[];
  private head: number;
  private size: number;
  private droppedEvents: number;

  constructor(maxEvents = MAX_STATS_EVENTS, nowMs = Date.now()) {
    this.maxEvents =
      typeof maxEvents === "number" && Number.isFinite(maxEvents) && maxEvents >= 1
        ? Math.floor(maxEvents)
        : MAX_STATS_EVENTS;
    this.statsSince = new Date(safeEpochMs(nowMs)).toISOString();
    this.aggregates = createEmptyAggregates();
    this.ring = [];
    this.head = 0;
    this.size = 0;
    this.droppedEvents = 0;
  }

  record(input: StatEventInput): StatEvent {
    const event = normalizeEvent(input);
    recordIntoAggregates(this.aggregates, event);

    if (this.size < this.maxEvents) {
      this.ring.push(event);
      this.size += 1;
    } else {
      this.ring[this.head] = event;
      this.head = (this.head + 1) % this.maxEvents;
      this.droppedEvents += 1;
    }

    return { ...event };
  }

  snapshot(query?: StatsQuery): StatsSnapshot;
  snapshot(query: StatsQuery | undefined, meta: StatsDaemonMeta): StatsResult;
  snapshot(query?: StatsQuery, meta?: StatsDaemonMeta): StatsSnapshot | StatsResult {
    const hasActorFilter = typeof query?.actor === "string";
    const actorFilter = hasActorFilter ? normalizeActorFilter(query!.actor) : undefined;
    const hasSinceFilter = typeof query?.sinceMs === "number" && Number.isFinite(query.sinceMs);
    const sinceMsFilter = hasSinceFilter ? query!.sinceMs! : undefined;
    const recentLimit =
      typeof query?.recent === "number" && Number.isInteger(query.recent) && query.recent > 0
        ? query.recent
        : 0;

    const filtered = hasActorFilter || hasSinceFilter;
    let sourceAgg = this.aggregates;
    let recentEvents: StatEvent[] | undefined;

    if (!filtered) {
      if (recentLimit > 0) {
        const count = Math.min(recentLimit, this.size);
        const start = this.size - count;
        recentEvents = [];
        for (let i = start; i < this.size; i += 1) {
          recentEvents.push({ ...this.ring[(this.head + i) % this.ring.length] });
        }
      }
    } else {
      const filteredAgg = createEmptyAggregates();
      const matched: StatEvent[] = [];
      for (let i = 0; i < this.size; i += 1) {
        const ev = this.ring[(this.head + i) % this.ring.length];
        if (hasActorFilter && (actorFilter === undefined || ev.actor !== actorFilter)) {
          continue;
        }
        if (hasSinceFilter && ev.ts < sinceMsFilter!) {
          continue;
        }
        recordIntoAggregates(filteredAgg, ev);
        if (recentLimit > 0) {
          matched.push(ev);
        }
      }
      sourceAgg = filteredAgg;
      if (recentLimit > 0) {
        const start = Math.max(0, matched.length - recentLimit);
        recentEvents = matched.slice(start).map((ev) => ({ ...ev }));
      }
    }

    const base: StatsSnapshot = {
      statsSince: this.statsSince,
      totalCalls: sourceAgg.totalCalls,
      okCalls: sourceAgg.okCalls,
      errorCalls: sourceAgg.errorCalls,
      diagnosticsCalls: sourceAgg.diagnosticsCalls,
      totalOutputBytes: sourceAgg.totalOutputBytes,
      shellTruncatedCalls: sourceAgg.shellTruncatedCalls,
      totalQueryMs: sourceAgg.totalQueryMs,
      droppedEvents: this.droppedEvents,
      retainedEvents: this.size,
      maxEvents: this.maxEvents,
      byCommand: materializeBucketMap(sourceAgg.byCommand),
      byLanguage: materializeBucketMap(sourceAgg.byLanguage),
      byActor: materializeActorMap(sourceAgg.byActor),
      byErrorCode: materializeCountMap(sourceAgg.byErrorCode),
      ...(recentEvents !== undefined ? { recent: recentEvents } : {}),
    };

    if (meta !== undefined) {
      return {
        ...meta,
        ...base,
      };
    }
    return base;
  }

  reset(query?: StatsQuery, nowMs?: number): StatsSnapshot;
  reset(query: StatsQuery | undefined, nowMs: number | undefined, meta: StatsDaemonMeta): StatsResult;
  reset(query?: StatsQuery, nowMs = Date.now(), meta?: StatsDaemonMeta): StatsSnapshot | StatsResult {
    const captured = meta !== undefined ? this.snapshot(query, meta) : this.snapshot(query);
    captured.reset = true;

    this.aggregates = createEmptyAggregates();
    this.ring = [];
    this.head = 0;
    this.size = 0;
    this.droppedEvents = 0;
    this.statsSince = new Date(safeEpochMs(nowMs)).toISOString();

    return captured;
  }
}
