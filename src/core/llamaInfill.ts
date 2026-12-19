/**
 * FIM over a managed llama-server's `/infill` (session-v97 M2), behind the same
 * `FimGenerateFn` seam as Ollama's `generateFim`.
 *
 * Only the wire differs: llama-server streams server-sent events
 * (`data: {"content": "...", "stop": false}`) where Ollama streams JSON lines.
 * The read loop, the silence bounds (`FIM_SILENCE`), `stopWhen`, abort and the
 * raw-body-to-channel order on an HTTP error are the shared `streamEvents` in
 * `ollama.ts`, so the two FIM paths cannot drift apart.
 *
 * Loopback only (goal Invariant 4): a non-loopback apiBase is refused before
 * any request.
 */
import { isLocalOpenAiBase } from "./loopback";
import { FIM_SAMPLER, FIM_SILENCE, streamEvents } from "./ollama";
import type { FimGenerateFn, FimGenerateParams, FimGenerateResult, StreamEvent, StreamWire } from "./ollama";

/** One SSE line's payload: the value of a `data:` field (one optional leading
 *  space dropped), `undefined` for anything that is not data (a blank line, a
 *  `:` comment, `event:`/`id:`/`retry:`). A bare JSON object line is read as
 *  data too, for a server that answered without SSE framing. */
export function parseSseLine(line: string): string | undefined {
  const l = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (l.startsWith("data:")) {
    const v = l.slice(5);
    return v.startsWith(" ") ? v.slice(1) : v;
  }
  if (l.trimStart().startsWith("{")) {
    return l;
  }
  return undefined;
}

/** A failure line some llama-server builds send instead of a data line. */
function sseErrorLine(line: string): StreamEvent | undefined {
  const l = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!l.startsWith("error:")) {
    return undefined;
  }
  const v = l.slice(6).trim();
  try {
    return { error: JSON.parse(v) as unknown };
  } catch {
    return { error: v === "" ? "error" : v };
  }
}

/** An SSE wire over `streamEvents`: `map` turns one data payload (parsed JSON,
 *  or the string `"[DONE]"`) into an event. */
export function sseWire(path: string, transport: string, label: string, map: (data: unknown) => StreamEvent): StreamWire {
  return {
    path,
    transport,
    label,
    // llama-server may hold the socket after `stop: true` / `[DONE]` (C1).
    endOnDone: true,
    // Loopback only: a redirect would carry the prompt (the user's code) to
    // whatever host it names, so it is an error, never followed.
    redirect: "error",
    cut: (cutBy, apiBase) => `${label} stream cut: ${cutBy} (${apiBase})`,
    noBody: `${label}: response has no body`,
    parse: (line) => {
      const err = sseErrorLine(line);
      if (err !== undefined) {
        return err;
      }
      const data = parseSseLine(line);
      if (data === undefined || data.trim() === "") {
        return undefined;
      }
      if (data.trim() === "[DONE]") {
        return map("[DONE]");
      }
      return map(JSON.parse(data) as unknown);
    },
  };
}

/** llama-server `/infill` stream events onto the shared event shape. */
export const INFILL_WIRE: StreamWire = sseWire("infill", "llama-server", "llama-server", (data) => {
  if (data === "[DONE]") {
    return { done: true };
  }
  const d = (data ?? {}) as { content?: unknown; stop?: unknown; error?: unknown };
  return {
    ...(typeof d.content === "string" ? { response: d.content } : {}),
    ...(d.stop === true ? { done: true } : {}),
    ...(d.error !== undefined ? { error: d.error } : {}),
  };
});


/** `generateInfill` over a given transport (verify.ts injects its own). */
export function generateInfillWith(fetchImpl?: typeof fetch): FimGenerateFn {
  const wire: StreamWire = fetchImpl === undefined ? INFILL_WIRE : { ...INFILL_WIRE, fetch: fetchImpl };
  return (params) => infill(params, wire);
}

export const generateInfill: FimGenerateFn = (params) => infill(params, INFILL_WIRE);

/** The `/infill` request body. `numCtx` is ignored: the server's `-c` is fixed
 *  at launch. */
export function infillBody(
  params: Pick<FimGenerateParams, "prefix" | "suffix" | "maxTokens" | "temperature" | "sampler">,
): Record<string, unknown> {
  const sampler = params.sampler ?? FIM_SAMPLER;
  return {
    input_prefix: params.prefix,
    input_suffix: params.suffix,
    n_predict: params.maxTokens,
    temperature: params.temperature,
    repeat_penalty: sampler.repeatPenalty,
    repeat_last_n: sampler.repeatLastN,
    top_k: sampler.topK,
    top_p: sampler.topP,
    stream: true,
    cache_prompt: true,
  };
}

async function infill(params: FimGenerateParams, wire: StreamWire): Promise<FimGenerateResult> {
  // The local-openai gate: http(s), loopback host, no credentials, no query or
  // fragment (a query would also drop the last path segment on resolution).
  if (!isLocalOpenAiBase(params.apiBase)) {
    params.log?.(`[fim] llama-server infill refused: ${params.apiBase} is not a loopback address`);
    throw new Error(`llama-server infill refuses a non-loopback apiBase (${params.apiBase})`);
  }
  const body = infillBody(params);
  const { text, ttftMs, totalMs, stopped } = await streamEvents(
    wire,
    params.apiBase,
    body,
    params.signal,
    undefined,
    params.stopWhen,
    FIM_SILENCE,
    params.log,
  );
  return { text, ttftMs, totalMs, ...(stopped ? { stopped: true } : {}) };
}
