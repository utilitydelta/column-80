/**
 * Streaming ollama client for FIM and instruct generation — one client, no
 * fork; both paths share the ndjson stream loop so timing and error
 * semantics cannot drift apart.
 *
 * Ported from utilitydelta/human-replay-vscode-extension src/ollama.ts
 * (generateFim, listModels, withTrailingSlash, safeText). Two deliberate
 * departures: the FIM request sends ollama's `suffix` param instead of a
 * locally built FIM template (ollama applies the model's native template, so
 * no `raw: true` and no stop-token list), and the response is streamed so
 * TTFT is measurable per request — the warm-latency oracle depends on it.
 */

import {
  boundBody,
  channelBodyLine,
  channelUnreadLine,
  cutStreamLine,
  displayText,
  HttpStatusError,
  providerReason,
  readBody,
} from "./errorBound";

export interface FimGenerateParams {
  apiBase: string;
  model: string;
  prefix: string;
  suffix: string;
  maxTokens: number;
  temperature: number;
  signal: AbortSignal;
  /** Called with the accumulated text after each non-empty chunk. Returning
   *  true ends the read: the reader is cancelled, the connection closes and
   *  ollama stops generating. A clean end, NOT an abort: the text read so far
   *  is the result. Releasing the connection IS the latency win the bound was
   *  measured for (p50 300ms to 141ms, p90 716ms to 173ms), so this is not a
   *  cosmetic early return. */
  stopWhen?: (textSoFar: string) => boolean;
  /** Evidence sink, the same one `InstructGenerateParams` declares and for the
   *  same reason: the shared `streamEvents` writes the RAW server body here on
   *  an HTTP failure, before the 400-char bound builds the throw.
   *
   *  It used to be absent, and the absence was invisible: one throw statement
   *  with two callers, only one of them passing a sink, so an audit walking
   *  throw sites reported the site as wired while an ollama 500 during FIM left
   *  nothing on the channel at all (scrap S58-1).
   *
   *  THE COST, accepted rather than discovered later: this is the per-keystroke
   *  path, so a server failing every keystroke now writes up to
   *  `CHANNEL_BODY_CHARS` per failure instead of the 400-char bounded copy. The
   *  channel is the only diagnostic surface a no-telemetry product has, and a
   *  FIM path that fails every keystroke is a broken server the user needs to
   *  see - which is the same trade roadmap item 69 already ruled for the
   *  instruct arms. */
  log?: (line: string) => void;
  /** Pins ollama's context window for this request; absent leaves the server
   *  default, which truncates silently past it. */
  numCtx?: number;
  /** The sampler settings, named rather than left to the server. Optional so a
   *  bare call keeps the request shape the frozen contracts pin; the product's
   *  only caller, CompletionService, always passes `FIM_SAMPLER`. */
  sampler?: FimSampler;
}

/** Sampler settings for a FIM request, in the product's names. */
export interface FimSampler {
  repeatPenalty: number;
  repeatLastN: number;
  topK: number;
  topP: number;
}

/**
 * Ollama 0.30's defaults, now sent explicitly. Ollama 0.40 serves FIM through
 * its llama-server runner, whose `repeat_penalty` default is 1.0; with nothing
 * named, 20 of 20 big-prompt completions ran past the suffix to num_predict,
 * and these four values restored a clean stop on 6 of 6 (session-v97 spike,
 * ollama040 item 7).
 */
export const FIM_SAMPLER: Readonly<FimSampler> = Object.freeze({
  repeatPenalty: 1.1,
  repeatLastN: 64,
  topK: 40,
  topP: 0.9,
});

export interface FimGenerateResult {
  text: string;
  ttftMs: number;
  totalMs: number;
  /** True when `stopWhen` ended the read rather than the model finishing.
   *  Absent when no `stopWhen` was passed. */
  stopped?: boolean;
}

export type FimGenerateFn = (params: FimGenerateParams) => Promise<FimGenerateResult>;

/** One parsed stream event, in Ollama's field names; another server's wire maps onto it. */
export interface StreamEvent {
  response?: string;
  /** A failure delivered INSIDE a 200. `unknown`, because that is the truth:
   *  this field is declared here and guaranteed by nobody. ollama documents a
   *  string and sends `{"message":...}` objects, and the type promising `string`
   *  is what made `String()` look safe at the read (scrap S58-9).
   *  `providerReason` in `errorBound.ts` is the only thing that reads it. */
  error?: unknown;
  done?: boolean;
  done_reason?: string;
}

// Seconds. Holds the model resident between requests; without it ollama
// unloads after its default 5 minutes and the next request pays a full
// model load.
const KEEP_ALIVE_S = 1800;

/**
 * A bound on SILENCE, not on duration. Queue Q5: a FIM request that never
 * yields pins single-flight forever, because the in-flight entry is only
 * displaced by a call with a DIFFERENT key and a same-key caller joins the dead
 * promise. So a server that accepts the connection and then goes quiet takes
 * FIM down until the user edits enough to re-key.
 *
 * The queue proposed "one AbortSignal.timeout", which is a TOTAL cap measured
 * from the request. Refuted before it was built: a local model on a cold cache
 * legitimately takes seconds, so a total cap turns a slow-but-working setup
 * into a broken one, which is worse than a rare hang. The watchdog is re-armed
 * on every line instead.
 */
export interface SilenceBound {
  /** Nothing at all on the stream yet: no line, empty or otherwise. Generous on
   *  purpose, because this covers a model load and FIM shares the server with
   *  fn-gen, so a request can queue behind a generation. */
  firstDataMs: number;
  /** A gap between LINES once the stream is talking. Tight by comparison,
   *  because a server that has started answering and then goes quiet for this
   *  long is a dead connection, not a thinking model. */
  stallMs: number;
}

/**
 * 60s to the first line, 20s between lines. Both deliberately generous: this
 * bound exists to un-wedge single-flight, not to enforce latency. The latency
 * story is elsewhere and already built - the debounce, `stopWhen`, and a caller
 * that discards a stale ghost.
 *
 * The stall number has an arm the first-data number does not. Swapping between
 * a small FIM model and a big instruct model measured 2 to 4.6 second reloads
 * (docs/user-manual.md), and 20s is over 4x the worst of those - which is the
 * scenario worth surviving, a FIM request queued behind an fn-gen generation.
 * 60s is a judgement call and is recorded as one in docs/constants.md.
 */
export const FIM_SILENCE: SilenceBound = { firstDataMs: 60_000, stallMs: 20_000 };

/**
 * What differs between two servers' streams, and nothing else: where the POST goes, what the
 * transport is called in an error, and how one line becomes an event. The read loop, the
 * silence watchdog, `stopWhen` and the raw-body-to-channel order are shared, so the FIM path on
 * llama-server (`llamaInfill.ts`) cannot drift from the one on Ollama.
 */
export interface StreamWire {
  /** Resolved against the apiBase with a trailing slash. */
  path: string;
  /** The transport name `HttpStatusError` and the channel lines carry ("ollama"). */
  transport: string;
  /** The name a message leads with ("Ollama"). */
  label: string;
  /** One line, CR and LF already split off the end or not; `undefined` = not an event
   *  (a blank line, an SSE comment). May throw on a malformed line, as JSON.parse does. */
  parse(line: string): StreamEvent | undefined;
  /** The transport. Absent = the global `fetch`, read at call time. */
  fetch?: typeof fetch;
  /** End the read at the done event and release the connection, even if the
   *  server holds the socket open (llama-server's `stop: true`). Absent for
   *  Ollama, whose stream ends after its done line, so its read is unchanged. */
  endOnDone?: boolean;
  /** Passed to fetch. A loopback-only wire sets "error": a redirect must not
   *  carry the prompt off the machine. Absent = fetch's default. */
  redirect?: "follow" | "error" | "manual";
  /** The message a silence-bound cut throws. */
  cut(cutBy: string, apiBase: string): string;
  /** The message a 2xx with no body throws. */
  noBody: string;
}

/** Ollama's newline-delimited JSON. */
export const OLLAMA_WIRE: StreamWire = {
  path: "api/generate",
  transport: "ollama",
  label: "Ollama",
  parse: (line) => (line.trim() ? (JSON.parse(line) as StreamEvent) : undefined),
  // COUPLING: the vscode toast translation (fnGen.ts, SERVICE_REJECT_TOASTS)
  // matches "Ollama stream cut:" and the HEAD of the no-body message.
  // Rewording past either marker silently demotes the toast to the catch-all.
  cut: (cutBy, apiBase) => `Ollama stream cut: ${cutBy} (${apiBase})`,
  noBody: "Ollama: response has no body",
};

export async function generateFim(params: FimGenerateParams): Promise<FimGenerateResult> {
  const body = {
    model: params.model,
    prompt: params.prefix,
    suffix: params.suffix,
    stream: true,
    keep_alive: KEEP_ALIVE_S,
    options: {
      num_predict: params.maxTokens,
      temperature: params.temperature,
      ...(params.numCtx !== undefined ? { num_ctx: params.numCtx } : {}),
      ...(params.sampler
        ? {
            repeat_penalty: params.sampler.repeatPenalty,
            repeat_last_n: params.sampler.repeatLastN,
            top_k: params.sampler.topK,
            top_p: params.sampler.topP,
          }
        : {}),
    },
  };
  const { text, ttftMs, totalMs, stopped } = await streamGenerate(
    params.apiBase,
    body,
    params.signal,
    undefined,
    params.stopWhen,
    // FIM only. The same hang can wedge the generate path, but fn-gen wraps
    // every generation in a cancellable progress affordance with a human
    // watching a deliberate gesture, so the failure reads completely
    // differently there. Filed separately rather than folded in.
    FIM_SILENCE,
    params.log,
  );
  // done_reason is not surfaced for FIM: a suggestion cut at num_predict is
  // still a usable infill prefix, unlike a truncated function body.
  // `stopped` is spread only when the read was cut, so a caller passing no
  // stopWhen sees the same three-field result it always has.
  return { text, ttftMs, totalMs, ...(stopped ? { stopped: true } : {}) };
}

export interface InstructGenerateParams {
  apiBase: string;
  model: string;
  /** The full user prompt; ollama applies the model's chat template. */
  prompt: string;
  maxTokens: number;
  temperature: number;
  /** Forwarded as options.num_gpu when set; omitted otherwise. */
  numGpu?: number;
  /** Context window for prompt + generation. Unset means ollama's 2048, which
   *  silently truncates. See the note at the request body. */
  numCtx?: number;
  /** Ollama's `think`. False turns reasoning off on models that default it on.
   *  Unset leaves the model's own default, which is how a non-reasoning model
   *  like qwen3-coder must be driven. */
  think?: boolean | string;
  signal: AbortSignal;
  /** Raw content chunks in arrival order, before any postprocessing. */
  onChunk?: (text: string) => void;
  /**
   * The STABLE HEAD of `prompt`: the rendered context blocks and nothing else,
   * exactly as `renderContextPrefix` produces them. Absent means this round has
   * no stable head.
   *
   * Only a backend that can cache a prefix reads it. ollama and the
   * OpenAI-compatible cloud client ignore it completely, and their request
   * bodies do not change by one byte when it is set: the prompt is still sent
   * whole, which is what keeps the local path the measurement baseline for
   * every language arm in the roadmap.
   */
  cachePrefix?: string;
  /** Evidence sink. The transport writes the RAW server body here on an HTTP
   *  failure, before the 400-char bound builds the throw, so the channel keeps
   *  the diagnostic the toast promises (roadmap item 69). Optional: a transport
   *  built without one still throws the same error and logs nothing. */
  log?: (line: string) => void;
}

export interface InstructGenerateResult {
  text: string;
  ttftMs: number;
  totalMs: number;
  /** ollama's done_reason from the final stream line ("stop", "length",
   *  ...); undefined when the server omits it. "length" means num_predict
   *  ran out — the fn-gen service rejects those as truncated. */
  doneReason?: string;
}

export type InstructGenerateFn = (
  params: InstructGenerateParams,
) => Promise<InstructGenerateResult>;

/**
 * Non-FIM instruct generation over the same /api/generate endpoint: prompt
 * only, no suffix param (suffix is what flips ollama into FIM templating),
 * no raw, no system — the assembled prompt already carries the instruction.
 * Same streaming, timing, and error contract as generateFim.
 */
export async function generateInstruct(
  params: InstructGenerateParams,
): Promise<InstructGenerateResult> {
  const body = {
    model: params.model,
    prompt: params.prompt,
    stream: true,
    keep_alive: KEEP_ALIVE_S,
    // Reasoning tokens are spent from the SAME num_predict budget as the
    // answer, and they are not the answer. Measured against qwen3.6:27b, which
    // reasons by default: every generation ran the budget to exactly 2048 and
    // was rejected as truncated, because the model never reached the function.
    // Any model that reasons by default is unusable here until this is false.
    ...(params.think !== undefined ? { think: params.think } : {}),
    options: {
      num_predict: params.maxTokens,
      temperature: params.temperature,
      // num_ctx bounds the prompt AND the generation together, and ollama's
      // default is 2048. Unset, a prompt over that is silently truncated to
      // fit: measured at exactly 2050 prompt tokens for three prompts of
      // 12.9KB, 13.1KB and 15.0KB of injected surface, all landing on the same
      // number. Nothing errors and nothing logs it, so injected types simply
      // stop reaching the model. Worse with num_predict at 2048, which alone
      // fills the default window and pushes the head of the prompt out under
      // context shift. Measured cost at the 16GB carve (num_gpu=30): 11.9GB
      // for 8192, 12.4GB for 16384, both leaving the co-resident FIM model its
      // room.
      ...(params.numCtx !== undefined ? { num_ctx: params.numCtx } : {}),
      // Spread-when-set keeps num_gpu out of the JSON entirely when unset,
      // so ollama's own scheduling stays in charge outside the carve.
      ...(params.numGpu !== undefined ? { num_gpu: params.numGpu } : {}),
    },
  };
  const result = await streamGenerate(
    params.apiBase,
    body,
    params.signal,
    params.onChunk,
    undefined,
    undefined,
    params.log,
  );
  // THE TERMINAL CHECK, and it lives here rather than in the reader loop on
  // purpose. `streamEvents` is shared with generateFim, and roadmap item 67
  // is about a half FUNCTION being proposed as complete - a half ghost is a
  // different, smaller failure the next keystroke discards. Tracking the signal
  // in the reader and spending it here is what keeps the check off the
  // keystroke path.
  //
  // `stopped` is not a cut: the caller's own `stopWhen` ended that read
  // deliberately and there was never going to be a done frame. No instruct
  // caller passes one today; the guard reads it anyway rather than relying on
  // that staying true.
  //
  // COUPLING: this message's HEAD is a marker in fnGen.ts
  // SERVICE_REJECT_TOASTS, matched with startsWith. Rewording past the marker
  // silently demotes the toast to the catch-all, which puts API vocabulary in
  // front of the user.
  if (!result.sawDone && result.stopped !== true) {
    // A cancel delivered inside the reader's LAST handleLine call lands after
    // that call's own signal check, and this guard is the only code between
    // there and the caller. Without this, the user who pressed cancel is told
    // their server went silent. Cancellation is a different outcome from
    // failure, and phase 5's cancel affordance is built on that being true at
    // the transport rather than at one consumer that happens to swallow it.
    //
    // INSIDE the cut branch, not before it: a stream that finished properly and
    // was cancelled a moment later still resolves, exactly as it did before.
    if (params.signal.aborted) {
      throw abortError();
    }
    // How far the server got, before the throw discards it. INSTRUCT ONLY: the
    // FIM reader shares `streamEvents` and a per-keystroke channel write of
    // partial ghosts is a different cost question, so this lives at the
    // instruct caller rather than in the shared reader (the same boundary the
    // FIM sink draws).
    params.log?.(cutStreamLine("ollama", result.text));
    throw new Error("Ollama: the stream ended before its done frame, so the reply is incomplete");
  }
  // The four DECLARED fields, spelled out. `sawDone` is this function's to
  // spend, not the caller's to read: three of the four backends behind
  // InstructGenerateFn have no such frame, so a fifth key present on one arm and
  // absent on the others reads as "no terminal frame" where it means "not
  // applicable".
  return {
    text: result.text,
    ttftMs: result.ttftMs,
    totalMs: result.totalMs,
    doneReason: result.doneReason,
  };
}

/** The Ollama stream: the shared reader over `OLLAMA_WIRE`. generateFim and
 *  generateInstruct are its only two callers. */
async function streamGenerate(
  apiBase: string,
  body: unknown,
  signal: AbortSignal,
  onChunk?: (text: string) => void,
  stopWhen?: (textSoFar: string) => boolean,
  silence?: SilenceBound,
  log?: (line: string) => void,
): ReturnType<typeof streamEvents> {
  return streamEvents(OLLAMA_WIRE, apiBase, body, signal, onChunk, stopWhen, silence, log);
}

/**
 * One POST, one line-framed stream (`wire` says how a line reads; Ollama's
 * is newline-delimited JSON). `text` concatenates `response`
 * chunks; ttftMs lands at the first non-empty chunk, totalMs at the done
 * line. Non-2xx or a streamed `error` field rejects; abort rejects with an
 * abort error. Only non-empty chunks reach onChunk, and none after the
 * signal aborts — checked per line, because one TCP read can carry several
 * lines and the abort may happen inside an earlier line's onChunk.
 *
 * `stopWhen` ends the read cleanly on the text read so far: no throw, no
 * AbortError, and the connection is released so the server stops generating.
 * That is a different outcome from `signal`, which still rejects.
 */
export async function streamEvents(
  wire: StreamWire,
  apiBase: string,
  body: unknown,
  signal: AbortSignal,
  onChunk?: (text: string) => void,
  stopWhen?: (textSoFar: string) => boolean,
  silence?: SilenceBound,
  log?: (line: string) => void,
): Promise<{
  text: string;
  ttftMs: number;
  totalMs: number;
  doneReason?: string;
  stopped?: boolean;
  /** Whether the terminal `done: true` frame arrived. Distinct from
   *  `doneReason`, which the server may omit on a perfectly complete stream.
   *  Required, for the reason spelled out at the inner annotation. */
  sawDone: boolean;
  /** The same fact for a direct caller of the reader (verifySetup): the
   *  terminal frame arrived. Its own name, so `sawDone` stays spent only at
   *  generateInstruct. Required, for the same reason as `sawDone`. */
  complete: boolean;
}> {
  // The silence watchdog owns the signal handed to fetch, so a bound that fires
  // cuts the socket. The caller's own signal is forwarded into it rather than
  // replaced: cancellation still means cancellation, and a bound firing is a
  // DIFFERENT outcome the caller can name.
  const watchdog = silence === undefined ? undefined : new AbortController();
  let cutBy: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disarm = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const arm = (ms: number, why: string): void => {
    if (watchdog === undefined) {
      return;
    }
    disarm();
    timer = setTimeout(() => {
      cutBy = why;
      watchdog.abort();
    }, ms);
    (timer as { unref?: () => void }).unref?.();
  };
  const forwardCallerAbort = (): void => watchdog?.abort(signal.reason);
  if (watchdog !== undefined) {
    if (signal.aborted) {
      watchdog.abort(signal.reason);
    } else {
      signal.addEventListener("abort", forwardCallerAbort, { once: true });
    }
  }
  const effectiveSignal = watchdog?.signal ?? signal;
  // Armed BEFORE the fetch: a server that accepts the connection and then never
  // answers is the hang this exists for, and it hangs before any line arrives.
  if (silence !== undefined) {
    arm(silence.firstDataMs, `silent for ${silence.firstDataMs}ms before any data`);
  }

  try {
    return await streamGenerateInner();
  } catch (err) {
    // A bound that fired reads as an AbortError from fetch, indistinguishable
    // from the user cancelling. Name it, or a dead server gets reported as the
    // editor's doing - the same wrong-cause failure item 55 was about, one
    // layer down.
    //
    // `!signal.aborted` matters: the timer can fire while the caller is
    // cancelling, inside the transport's abort-to-error latency, and whichever
    // error arrives would otherwise be relabelled a stream cut. Disarming in
    // the forwarder instead would remove the backstop for a transport that
    // ignores its signal, so the gate goes here.
    if (cutBy !== undefined && !signal.aborted) {
      // COUPLING: the vscode toast translation (fnGen.ts,
      // SERVICE_REJECT_TOASTS) matches this reject on the substring
      // "Ollama stream cut:". Rewording past that marker silently demotes
      // the toast to the catch-all.
      throw new Error(wire.cut(cutBy, apiBase));
    }
    throw err;
  } finally {
    disarm();
    signal.removeEventListener("abort", forwardCallerAbort);
  }

  async function streamGenerateInner(): Promise<{
    text: string;
    ttftMs: number;
    totalMs: number;
    doneReason?: string;
    stopped?: boolean;
    // REQUIRED, not optional, and that is the point. `generateInstruct` treats
    // a missing terminal frame as a failed generation, so this field decides
    // whether every instruct round succeeds. Declared optional and returned
    // through a conditional spread, deleting the spread would leave it
    // `undefined` on every stream - the guard would fire on every generation
    // and tell every user their server went silent - and `tsc --noEmit` would
    // stay green, because excess-property checking does not reach a spread.
    // Required at both annotations plus a plain `sawDone,` in the return makes
    // that a compile error at both ends.
    sawDone: boolean;
    // Filled from the same source as `sawDone`, for direct callers of the
    // reader. Required here too, on the function that fills it.
    complete: boolean;
  }> {
    const url = new URL(wire.path, withTrailingSlash(apiBase));

    const started = Date.now();
    const res = await (wire.fetch ?? fetch)(url, {
      method: "POST",
      ...(wire.redirect !== undefined ? { redirect: wire.redirect } : {}),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: effectiveSignal,
    });

    if (!res.ok) {
      // Read ONCE, log the raw copy, then bound the same string for the throw.
      // The order is the whole point: the toast's "the full message is in the
      // output channel" is only true if the channel saw the body before the
      // 400-char bound did (roadmap item 69, ruled 2026-08-22).
      const body = await readBody(res);
      log?.(
        body.read
          ? channelBodyLine(wire.transport, res.status, body.text)
          : channelUnreadLine(wire.transport, res.status),
      );
      const raw = body.read ? body.text : "<no body>";
      throw new HttpStatusError(
      wire.transport,
      res.status,
      `${wire.label} ${res.status} ${boundBody(res.statusText)}: ${boundBody(raw)}`,
    );
    }
    if (!res.body) {
      // COUPLING: this message's HEAD is a marker in fnGen.ts
      // SERVICE_REJECT_TOASTS, which matches the transport class with
      // startsWith. Rewording past the marker silently demotes the toast to
      // the catch-all, which puts API vocabulary in front of the user.
      throw new Error(wire.noBody);
    }

    let text = "";
    let ttftMs: number | undefined;
    let totalMs: number | undefined;
    let doneReason: string | undefined;
    let stopped = false;
    let sawDone = false;

    const handleLine = (line: string): void => {
      if (signal.aborted) {
        throw abortError();
      }
      // Re-armed on ANY line, before the blank-line return, because the bound is
      // on SILENCE and a line is not silence. Re-arming only on a non-empty
      // `response` token cut demonstrably-live streams: `{"response":""}` is a
      // real shape here (the terminal line carries one, and a think-enabled model
      // emits them), and any proxy in front of ollama may keepalive. `apiBase` is
      // a free-form setting, so a proxy is a supported deployment.
      //
      // The residual, stated rather than hidden: a server that emits lines
      // forever and never finishes is never cut. That is a live connection rather
      // than a hang, the user can cancel it, and cutting it is the failure this
      // bound is not allowed to cause.
      if (silence !== undefined) {
        arm(silence.stallMs, `silent for ${silence.stallMs}ms after ${text.length} chars`);
      }
      const evt = wire.parse(line);
      if (evt === undefined) {
        return;
      }
      if (evt.error) {
        // A 200 whose stream carries its failure inside the JSON. This never
        // passed through an HTTP error body, so the bound never saw it, and the
        // string is ONE line, which is how a toast correctly bounded to one line
        // came to be 100KB wide (roadmap item 63).
        //
        // `providerReason` and not `String()`, which is what this used to be.
        // The field is DECLARED string here and guaranteed by nobody, and
        // `String()` got two things wrong on shapes ollama really sends:
        // `{"error":{"message":"upstream overloaded"}}` rendered
        // `Ollama error: [object Object]`, throwing away the only part that
        // says what happened, and plain JSON carrying a non-callable
        // `toString` made `String()` itself raise a TypeError out of the
        // reader - unmarked, so the toast translation could not classify it and
        // the catch-all put JS internals on screen. Same fix, same helper, as
        // the cloud and Anthropic arms took (scrap S58-9). A plain string comes
        // back unchanged, so the ordinary case is byte-identical.
        throw new Error(`${wire.label} error: ${boundBody(providerReason(evt.error))}`);
      }
      if (evt.response) {
        if (ttftMs === undefined) {
          ttftMs = Date.now() - started;
        }
        text += evt.response;
        onChunk?.(evt.response);
      }
      if (evt.done) {
        totalMs = Date.now() - started;
        // TWO facts, and they are not the same one. `doneReason` is what the
        // model said about finishing and is absent whenever the server omits
        // `done_reason`; `sawDone` is whether the terminal frame arrived at
        // all. Only the second answers "did this stream end, or did it stop".
        // A guard written on `doneReason === undefined` calls a legitimate
        // `{"done":true}` with no reason a cut (roadmap item 67).
        sawDone = true;
        doneReason = evt.done_reason;
        return;
      }
      // Consulted after the done check so a model that finished on the same
      // line it delivered its last chunk is never reported as cut short: the
      // caller reads `stopped` as "the bound ended this, not the model".
      if (evt.response && stopWhen?.(text)) {
        stopped = true;
        // The wall clock where the read ENDED, so a bounded request reports what
        // the user actually waited rather than what the generation would have
        // cost had it run out.
        totalMs = Date.now() - started;
      }
    };

    const ended = (): boolean => wire.endOnDone === true && sawDone;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          handleLine(line);
          if (stopped || ended()) {
            break;
          }
        }
        if (stopped || ended()) {
          break;
        }
      }
      // The trailing partial line is only ever completed by more reading, and
      // there is none once the bound is satisfied.
      if (!stopped && !ended()) {
        handleLine(buffer);
      }
    } catch (err) {
      // A parse or ollama-error throw leaves the connection open; release it
      // so the next request does not queue behind a dead stream.
      void reader.cancel().catch(() => undefined);
      throw err;
    }
    if (stopped || ended()) {
      // Releasing the reader closes the connection, and closing the connection
      // is what makes ollama abandon the rest of the generation. Without it the
      // server keeps decoding tokens nobody will read and the next keystroke
      // queues behind them, which is the whole latency win thrown away.
      void reader.cancel().catch(() => undefined);
    }

    // Fallbacks resolve total first so a chunkless stream can never report
    // ttft later than total: ttft falls back to total, not to a timestamp
    // taken after the done line was handled.
    const end = Date.now() - started;
    const total = totalMs ?? end;
    return {
      text,
      ttftMs: ttftMs ?? total,
      totalMs: total,
      doneReason,
      ...(stopped ? { stopped: true } : {}),
      // Reported, never acted on HERE. This reader is shared by generateFim and
      // generateInstruct, and only the instruct path may treat a missing
      // terminal frame as a failure: a cut FIM ghost is visibly wrong, costs a
      // keystroke and is discarded by the next one, while a cut function is
      // proposed to the user as complete. Spent at generateInstruct.
      //
      // A plain field, not a conditional spread like `stopped` above: a spread
      // is invisible to excess-property checking, so the compiler would not
      // notice it going missing.
      sawDone,
      complete: sawDone,
    };
  }
}

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

/** Installed model names (with tags), or undefined when the server is
 *  unreachable or unhappy — one call answers both "is the server up" and
 *  "is the model pulled". */
export async function listModels(apiBase: string, signal?: AbortSignal): Promise<string[] | undefined> {
  try {
    const res = await fetch(new URL("api/tags", withTrailingSlash(apiBase)), { signal });
    if (!res.ok) {
      return undefined;
    }
    const json = (await res.json()) as { models?: { name?: string }[] };
    return (json.models ?? []).map((m) => m.name ?? "").filter((n) => n !== "");
  } catch {
    return undefined;
  }
}

/** Whether a listModels answer carries the model. Ollama catalogues an untagged
 *  pull as `name:latest`, so a bare configured name matches its `:latest` row. */
export const hasModel = (models: string[], model: string): boolean =>
  models.includes(model) || models.includes(`${model}:latest`);

// Model pull, ported from the human-replay-vscode-extension's src/ollama.ts
// (same author). Same module as the generate clients: one ollama client, no
// fork. The caller owns consent - pullModel is only ever reached from an
// explicit, logged ratify gesture.

/** One line of ollama's streaming pull response. */
export interface PullEvent {
  /** `unknown` for the same reason `error` below is: this is a `JSON.parse`
   *  product and the declaration is a wish. A registry or proxy answering
   *  `{"status":{...}}` used to reach `String()`, which THROWS on a structure
   *  whose `toString` is not callable. The type is what forces the coercion. */
  status?: unknown;
  /** Declared here, guaranteed by nobody - see `StreamEvent.error`. The pull
   *  path shares the generate path's coercion and moves with it. */
  error?: unknown;
  digest?: string;
  total?: number;
  completed?: number;
}

/** Running aggregate over a pull's per-layer progress events - pure, so the
 *  percentage math is testable without a server. Layers arrive interleaved;
 *  overall progress is completed-over-total across every layer seen so far,
 *  clamped monotonic because a progress bar must never run backwards. */
export class PullProgress {
  private readonly layers = new Map<string, { total: number; completed: number }>();
  private high = 0;

  note(evt: PullEvent): number | undefined {
    if (evt.digest && evt.total) {
      // A digest event without completed registers the layer at 0: the
      // size is known, nothing of it has arrived yet.
      this.layers.set(evt.digest, { total: evt.total, completed: evt.completed ?? 0 });
    }
    let total = 0;
    let completed = 0;
    for (const layer of this.layers.values()) {
      total += layer.total;
      completed += layer.completed;
    }
    if (total === 0) {
      return undefined;
    }
    // Two clamps: min(1, ...) caps a server over-report
    // (completed > total) at 100%, and the high-watermark keeps the return
    // non-decreasing when a new layer grows the denominator mid-pull.
    this.high = Math.max(this.high, Math.min(1, completed / total));
    return this.high;
  }
}

/** Pull a model through POST /api/pull - cross-platform, no shell. Streams
 *  layer progress into onProgress ([0..1] once sizes are known). Rejects on
 *  server error, a pull-stream error event, or abort. */
export async function pullModel(
  apiBase: string,
  model: string,
  signal: AbortSignal,
  onProgress: (fraction: number | undefined, status: string) => void,
  // DEFAULTED, not optional, and the default is what keeps the published arity
  // at four. `Function.length` counts parameters before the first default, and
  // `test/blind5-pull.test.cjs` pins `pullModel.length === 4` to prove the
  // AbortSignal has no default-argument escape hatch (the never-auto-pull
  // contract). A bare `log?:` would read 5 and break that row without weakening
  // anything it protects, so the sink carries its own no-op instead.
  log: (line: string) => void = () => undefined,
): Promise<void> {
  const url = new URL("api/pull", withTrailingSlash(apiBase));
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, stream: true }),
    signal,
  });
  if (!res.ok) {
    // Same ordering as the generate path above, for the same reason: the pull
    // failure toast points at the channel too (`firstRun.ts`).
    const body = await readBody(res);
    // Optional-chained even though the parameter is defaulted: a default fires
    // for `undefined` and NOT for `null`, and a caller passing null would
    // otherwise get "log is not a function" INSTEAD of the server's own error.
    // The diagnostic is best effort and must never replace the failure it
    // describes. The three sibling sites are chained for the same reason.
    log?.(
      body.read
        ? channelBodyLine("ollama-pull", res.status, body.text)
        : channelUnreadLine("ollama-pull", res.status),
    );
    const raw = body.read ? body.text : "<no body>";
    throw new HttpStatusError(
      "ollama",
      res.status,
      `Ollama ${res.status} ${boundBody(res.statusText)}: ${boundBody(raw)}`,
    );
  }
  if (!res.body) {
    throw new Error("Ollama: pull response has no body");
  }

  const progress = new PullProgress();
  const handleLine = (line: string): void => {
    if (!line.trim()) {
      return;
    }
    const evt = JSON.parse(line) as PullEvent;
    if (evt.error) {
      // Same shape as the generate path above, and it moves with it: a failure
      // inside a 200, on one line, straight into a toast. The coercion is
      // `providerReason` for the reasons spelled out at the generate site.
      throw new Error(boundBody(providerReason(evt.error)));
    }
    // The status phrase is server-controlled too, and it goes to a progress
    // notification rather than an error, so no catch-all shortens it either.
    //
    // `displayText` AND NOT `String`, because `String` on a `JSON.parse`
    // product is a throw site: `{"status":{"toString":1}}` raised a TypeError
    // out of this handler, through the read loop and `pullModel` and into the
    // download's catch, where it carried no marker the translation table could
    // classify - a progress event killing a download with the same unclassified
    // failure the `evt.error` line above exists to stop. The real registry
    // sends strings; a proxy or a custom `apiBase` is the exposure.
    onProgress(progress.note(evt), boundBody(displayText(evt.status)));
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        handleLine(line);
      }
    }
    handleLine(buffer);
  } catch (err) {
    // Same discipline as streamEvents: an error thrown mid-stream leaves
    // the connection open; release it so later requests do not queue behind
    // a dead stream.
    void reader.cancel().catch(() => undefined);
    throw err;
  }
}

export function withTrailingSlash(base: string): string {
  return base.endsWith("/") ? base : base + "/";
}

