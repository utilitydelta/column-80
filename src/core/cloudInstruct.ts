/**
 * Optional cloud instruct backend: a frontier model over an OpenAI-compatible
 * chat-completions endpoint, swapped in behind the SAME InstructGenerateFn seam
 * the local ollama client fills. Only the fn-gen path (function/struct/test/
 * repair) ever reaches here; FIM is always local (chat APIs have no native
 * `suffix` infill, and per-keystroke round trips to a paid frontier model are a
 * non-starter).
 *
 * Why one client, not four: OpenAI, xAI (Grok), Anthropic (Claude), and Gemini
 * all expose the same `/chat/completions` wire contract - the last two through
 * their OpenAI-compatibility layers. Plain prompt-in/text-out with no tools
 * needs nothing those compat layers lack, so a provider is just a base URL. The
 * model id stays the user's `fnGenModel` setting so a model rename never rots a
 * constant in here.
 *
 * This backend leaves the machine. It is off by default and gated on an
 * explicit provider setting plus an API key; the local path is untouched when
 * no provider is chosen. See ARCHITECTURE.md ("What this is NOT" / the offline
 * invariant) for the trust framing.
 *
 * The same wire also serves `local-openai`: a llama-server, Basalt or LM Studio
 * on THIS machine. That door does not leave the machine, and two structural
 * rules keep it that way: the base must pass `isLocalOpenAiBase` before any
 * request, and redirects are refused rather than followed, so a loopback proxy
 * cannot forward a private prompt somewhere else. It sends no key.
 */

import { InstructGenerateFn, InstructGenerateParams, InstructGenerateResult } from "./ollama";

import {
  boundBody,
  channelBodyLine,
  channelUnreadLine,
  cutStreamLine,
  HttpStatusError,
  providerReason,
  readBody,
} from "./errorBound";
import { isLocalOpenAiBase } from "./loopback";

export interface CloudProvider {
  id: string;
  /** Human-facing name for settings and evidence. */
  label: string;
  /** Root the `/chat/completions` path hangs off. Stable infrastructure, not a
   *  model id - safe to pin. */
  baseUrl: string;
}

/** The generic escape hatch: any other OpenAI-compatible server (OpenRouter,
 *  Groq, DeepSeek, a local vLLM), where the base URL comes from the user. */
export const OPENAI_COMPATIBLE = "openai-compatible";

/** A local OpenAI-compatible server on this machine (llama-server, Basalt, ...).
 *  Loopback only and offline, so it is not a cloud provider. */
export const LOCAL_OPENAI = "local-openai";

// Named providers carry only the base URL. Anthropic and Gemini point at their
// OpenAI-compat surfaces, so all four are the same code path.
export const CLOUD_PROVIDERS: Record<string, CloudProvider> = {
  openai: { id: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  anthropic: { id: "anthropic", label: "Anthropic (Claude)", baseUrl: "https://api.anthropic.com/v1" },
  xai: { id: "xai", label: "xAI (Grok)", baseUrl: "https://api.x.ai/v1" },
  gemini: {
    id: "gemini",
    label: "Google (Gemini)",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  },
};

export interface CloudInstructConfig {
  /** Resolved endpoint root: a preset's baseUrl or the user's override. */
  baseUrl: string;
  apiKey: string;
  /** Evidence sink, the same field and the same contract the Anthropic client
   *  carries. The transport writes the RAW server body here on an HTTP failure,
   *  before the 400-char bound builds the throw (roadmap item 69). */
  log?: (line: string) => void;
}

/**
 * `reasoning_effort`, from the shared `think` param, or nothing.
 *
 * A STRING IS PASSED THROUGH VERBATIM because the levels belong to the provider
 * and change by generation: gpt-5.6 accepts `none` and refuses `minimal`, and a
 * closed list in this file would be wrong the first time that moved. If the
 * value is refused, the provider's own message reaches the channel and the
 * toast, which is the honest failure.
 */
function reasoningField(think: boolean | string | undefined): { reasoning_effort?: string } {
  if (think === false) {
    return { reasoning_effort: "none" };
  }
  if (typeof think === "string" && think.trim() !== "") {
    return { reasoning_effort: think.trim() };
  }
  return {};
}

/** One SSE line's parsed choice fields; everything else in the frame is ignored
 *  (usage, reasoning traces, tool calls - none land in a function body). */
interface StreamDelta {
  choices?: { delta?: { content?: string }; finish_reason?: string | null }[];
  /** A provider failure delivered INSIDE a 200, the OpenAI-compatible sibling
   *  of ollama's in-stream `error` field and Anthropic's SSE error event.
   *
   *  `unknown`, because that is the truth: this field is declared here and
   *  guaranteed by nobody, and the four compat surfaces this client serves do
   *  not agree on its shape. `providerReason` in `errorBound.ts` is the only
   *  thing that reads it. An earlier version of this declaration promised
   *  `{ message?: string }` and the code below believed it, which lost the
   *  reason on a string envelope and let a crafted `toString` throw out of the
   *  reader. */
  error?: unknown;
}

/**
 * The parts of the request body that newer models reject outright. OpenAI's
 * reasoning-era models (gpt-5 and the o-series) renamed `max_tokens` to
 * `max_completion_tokens` and dropped `temperature` entirely, and other compat
 * surfaces have not followed; there is no single body that both eras accept.
 *
 * Rather than pin a model-id list that rots on every rename - the same reason
 * the presets above carry no model - the dialect is LEARNED from the provider's
 * own 400. The first request for an unknown model goes out in the old shape,
 * and a rejection naming the offending param narrows it. Nothing is generated
 * on that failed attempt, so the cost is one fast round trip, paid once.
 */
interface ChatDialect {
  tokenParam: "max_tokens" | "max_completion_tokens";
  sendTemperature: boolean;
}

const DEFAULT_DIALECT: ChatDialect = { tokenParam: "max_tokens", sendTemperature: true };

/** Learned quirks per endpoint+model. A stale entry costs nothing: the retry
 *  loop re-derives the dialect from whatever the provider says next. */
const learnedDialects = new Map<string, ChatDialect>();

/**
 * Narrow the dialect from a rejected request, or undefined when the error is
 * not one this client can adapt to (bad key, unknown model, quota - all of
 * which belong in front of the user unchanged).
 *
 * Both branches are one-way, so the retry loop they drive terminates.
 */
function adaptDialect(status: number, detail: string, current: ChatDialect): ChatDialect | undefined {
  if (status !== 400) {
    return undefined;
  }
  // `param` is the reliable half of an OpenAI error; the message text is the
  // fallback for compat servers that echo the complaint without the field.
  const param = errorParam(detail);
  if (
    current.tokenParam === "max_tokens" &&
    (param === "max_tokens" || detail.includes("max_completion_tokens"))
  ) {
    return { ...current, tokenParam: "max_completion_tokens" };
  }
  // Dropping temperature hands the sampling decision to the provider's default.
  // A body the model refuses to read is worth less than one sampled its way.
  if (current.sendTemperature && param === "temperature") {
    return { ...current, sendTemperature: false };
  }
  return undefined;
}

function errorParam(detail: string): string | undefined {
  try {
    const parsed = JSON.parse(detail) as { error?: { param?: unknown } };
    const param = parsed.error?.param;
    return typeof param === "string" ? param : undefined;
  } catch {
    return undefined;
  }
}

/** Which door into the shared OpenAI-compatible engine a request came through.
 *  It names the transport on every evidence line and typed error, and it picks
 *  the literal throw at each site below. The throws stay literal per transport
 *  rather than templated: their heads are markers other modules match. */
type ChatTransport = "cloud" | typeof LOCAL_OPENAI;

interface ChatEndpoint {
  transport: ChatTransport;
  baseUrl: string;
  /** Sent as a Bearer header only when present and non-empty. The local
   *  transport passes none, so no `Authorization` header is ever sent there. */
  apiKey?: string;
  log?: (line: string) => void;
}

/**
 * Build an InstructGenerateFn bound to one provider endpoint + key. The
 * returned fn ignores the ollama-only params (`apiBase`, `numGpu`): the base
 * URL is fixed at construction and there is no GPU to carve.
 */
export function makeCloudInstruct(config: CloudInstructConfig): InstructGenerateFn {
  return (params: InstructGenerateParams): Promise<InstructGenerateResult> =>
    streamChat(
      { transport: "cloud", baseUrl: config.baseUrl, apiKey: config.apiKey, log: (line) => config.log?.(line) },
      params,
    );
}

export interface LocalOpenAiInstructConfig {
  /** A loopback base such as `http://127.0.0.1:8080/v1`. Anything else is
   *  refused at call time, before a request exists. */
  baseUrl: string;
  /** Evidence sink, the same contract `CloudInstructConfig.log` carries. */
  log?: (line: string) => void;
}

/**
 * The `local-openai` transport: the shared engine against a server on this
 * machine. Defence in depth behind the service builder's own gate, so a direct
 * headless caller handed a remote base dials nothing either.
 */
export function makeLocalOpenAiInstruct(config: LocalOpenAiInstructConfig): InstructGenerateFn {
  return async (params: InstructGenerateParams): Promise<InstructGenerateResult> => {
    if (!isLocalOpenAiBase(config.baseUrl)) {
      throw new Error("Local OpenAI: refused non-loopback endpoint");
    }
    return streamChat(
      { transport: LOCAL_OPENAI, baseUrl: config.baseUrl.trim(), log: (line) => config.log?.(line) },
      params,
    );
  };
}

/** A 3xx, or the opaque response `redirect: "manual"` yields where the runtime
 *  follows the spec. Either way the `Location` is not followed. */
function isRedirect(res: Response): boolean {
  return res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);
}

/**
 * The models a local OpenAI-compatible server says it serves, in its order, or
 * undefined when it could not say: unreachable, aborted, refused, redirected,
 * or an answer that is not the `{ data: [{ id }] }` shape.
 *
 * The caller bounds it. The optional `signal` is the caller's, the way
 * `listModels` in ollama.ts takes one; a timeout built here would reject with a
 * TimeoutError that reads as a failure rather than a cancel.
 */
export async function listOpenAiModels(baseUrl: string, signal?: AbortSignal): Promise<string[] | undefined> {
  if (!isLocalOpenAiBase(baseUrl)) {
    return undefined;
  }
  try {
    const res = await fetch(new URL("models", withTrailingSlash(baseUrl.trim())), {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (isRedirect(res) || !res.ok) {
      void res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const json = (await res.json()) as { data?: unknown } | null;
    const data = json?.data;
    if (!Array.isArray(data)) {
      return undefined;
    }
    const ids: string[] = [];
    for (const entry of data) {
      const id = (entry as { id?: unknown } | null)?.id;
      if (typeof id !== "string") {
        continue;
      }
      const trimmed = id.trim();
      if (trimmed !== "" && !ids.includes(trimmed)) {
        ids.push(trimmed);
      }
    }
    return ids;
  } catch {
    return undefined;
  }
}

/**
 * A `/models` id made safe to print: C0 and C1 controls, DEL, U+2028, U+2029
 * and `=` become `\uXXXX`. The ids are server-chosen text. A newline in one
 * would make a fail-closed tier message multi-line or write a forged `[carve]`
 * line into the channel; an `=` would forge a `key=value` field such as
 * `fnGen=enabled` inside a real line. Display only: gating and requests use
 * the raw id.
 */
export function printableModelId(id: string): string {
  return id.replace(
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029=]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

async function streamChat(
  config: ChatEndpoint,
  params: InstructGenerateParams,
): Promise<InstructGenerateResult> {
  const { res, started } = await postChat(config, params);

  if (!res.body) {
    // COUPLING: this message's HEAD is a marker in fnGen.ts
    // SERVICE_REJECT_TOASTS, which matches the transport class with
    // startsWith. Rewording past the marker silently demotes the toast to
    // the catch-all, which puts API vocabulary in front of the user.
    if (config.transport === "cloud") {
      throw new Error("Cloud: response has no body");
    }
    throw new Error("Local OpenAI: response has no body");
  }

  let text = "";
  let ttftMs: number | undefined;
  let totalMs: number | undefined;
  let doneReason: string | undefined;
  // The two terminal signals this dialect has. EITHER ends a stream; neither is
  // a cut. See the guard after the reader loop for why the rule is a disjunction
  // rather than a requirement on `[DONE]`.
  let sawDone = false;
  let sawFinish = false;

  const handleLine = (line: string): void => {
    if (params.signal.aborted) {
      throw abortError();
    }
    const trimmed = line.trim();
    // SSE framing: blank separators and `:` comments (provider keepalives)
    // carry no data. Only `data:` lines do.
    if (trimmed === "" || trimmed.startsWith(":") || !trimmed.startsWith("data:")) {
      return;
    }
    const payload = trimmed.slice("data:".length).trim();
    // The stream's own end sentinel, distinct from finish_reason on the frame.
    if (payload === "[DONE]") {
      totalMs = Date.now() - started;
      sawDone = true;
      return;
    }
    const evt = JSON.parse(payload) as StreamDelta;
    // A 200 whose stream carries the failure. Before this branch the frame was
    // parsed, matched nothing and vanished: the call resolved with empty text
    // and the user was told the model produced nothing usable, while the
    // provider had said it was overloaded (roadmap item 67, third hole).
    //
    // NO CRAFTED SENTENCE, and that is the ruling rather than an omission
    // (docs/supersessions.md S20, ratified 2026-08-22, extended to this arm).
    // This is a GENERIC provider envelope: a rate limit, a refused key and a
    // malformed request all arrive through it. All three were driven on the
    // Anthropic arm, and the crafted sentence told a user with a bad key to
    // check a server that was fine. The provider's own message is the
    // actionable half; what a crafted sentence would remove is the only part
    // that says what happened.
    //
    // Deliberately word-for-word the Anthropic arm's shape. One event, one
    // wording, across the two transports that can raise it.
    //
    // COUPLING: this message's HEAD is an entry in fnGen.ts PAYLOAD_CARRIERS,
    // which is what stops a service marker inside the provider's own text from
    // drawing that service's sentence.
    //
    // Fires on ANY error frame, including one that arrives after a
    // `finish_reason` or a `[DONE]`, and the banked body is refused with it.
    // Deliberate: a provider that says "error" after saying "done" has said
    // something is wrong with the reply, and this product's expensive failure
    // is proposing a body the user then has to unpick.
    if (evt.error) {
      if (config.transport === "cloud") {
        throw new Error(`Cloud reported an error mid-reply: ${boundBody(providerReason(evt.error))}`);
      }
      throw new Error(`Local OpenAI reported an error mid-reply: ${boundBody(providerReason(evt.error))}`);
    }
    const choice = evt.choices?.[0];
    const chunk = choice?.delta?.content;
    if (chunk) {
      if (ttftMs === undefined) {
        ttftMs = Date.now() - started;
      }
      text += chunk;
      params.onChunk?.(chunk);
    }
    // finish_reason "length" is the truncation signal the fn-gen service
    // rejects on; map onto the local doneReason vocabulary so one guard covers
    // both backends. Any other reason ("stop", ...) passes through untranslated.
    if (choice?.finish_reason) {
      sawFinish = true;
      doneReason = choice.finish_reason;
    }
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
    // A parse or abort throw leaves the connection open; release it so the next
    // request does not queue behind a dead stream (same discipline as ollama).
    void reader.cancel().catch(() => undefined);
    throw err;
  }

  // THE TERMINAL CHECK. A stream is complete when a `finish_reason` arrived OR
  // a `[DONE]` sentinel arrived; it is a cut when the loop ends with neither.
  //
  // A disjunction rather than a requirement on `[DONE]`, because `handleLine`
  // already tolerates providers that omit it and a hard requirement would turn
  // a working provider red. The cost is stated rather than hidden: a provider
  // that sends NEITHER signal goes red here, and nothing in this repo has
  // watched a real cloud endpoint finish a stream. That is an accepted risk,
  // and the thing that would settle it is one drive against a real endpoint.
  //
  // Before this, the reader broke on `done` without asking whether the stream
  // had finished, and a socket closed after two content deltas resolved as a
  // complete generation: the half function of roadmap item 67.
  //
  // COUPLING: this message's HEAD is a marker in fnGen.ts
  // SERVICE_REJECT_TOASTS, matched with startsWith. Rewording past the marker
  // silently demotes the toast to the catch-all.
  if (!sawFinish && !sawDone) {
    // A cancel delivered inside the reader's LAST handleLine call lands after
    // that call's own signal check, and this guard is the only code between
    // there and the caller. Cancellation is a different outcome from failure;
    // without this the user who pressed cancel is told their server went
    // silent. Inside the cut branch, so a stream that finished properly and was
    // cancelled a moment later still resolves.
    if (params.signal.aborted) {
      throw abortError();
    }
    // How far the provider got, before the throw discards it. Word for word the
    // local arm's treatment, through the same renderer: one format, so a
    // support reader does not have to learn two (scrap S58-6).
    config.log?.(cutStreamLine(config.transport, text));
    if (config.transport === "cloud") {
      throw new Error("Cloud: the stream ended before any terminal signal, so the reply is incomplete");
    }
    throw new Error("Local OpenAI: the stream ended before any terminal signal, so the reply is incomplete");
  }

  const end = Date.now() - started;
  const total = totalMs ?? end;
  return { text, ttftMs: ttftMs ?? total, totalMs: total, doneReason };
}

/**
 * Send the request, re-sending once per dialect quirk the provider names in a
 * 400. Returns the accepted response and the clock start of the attempt that
 * produced it, so a rejected probe never inflates the reported TTFT.
 */
async function postChat(
  config: ChatEndpoint,
  params: InstructGenerateParams,
): Promise<{ res: Response; started: number }> {
  const url = new URL("chat/completions", withTrailingSlash(config.baseUrl));
  const key = `${config.baseUrl}\n${params.model}`;
  let dialect = learnedDialects.get(key) ?? DEFAULT_DIALECT;
  const local = config.transport === LOCAL_OPENAI;

  for (;;) {
    const started = Date.now();
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Bearer is the shared scheme across all four compat surfaces. Only
        // sent when there is a key: the local transport has none.
        ...(config.apiKey !== undefined && config.apiKey !== "" ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify(chatBody(params, dialect)),
      signal: params.signal,
      // NOT FOLLOWED on the local transport: a loopback proxy answering 3xx
      // would otherwise carry the prompt to wherever `Location` points.
      // "manual" rather than "error", because undici reports "error" as
      // `TypeError: fetch failed`, which reads as a server that did not answer.
      ...(local ? { redirect: "manual" as const } : {}),
    });
    if (local && isRedirect(res)) {
      void res.body?.cancel().catch(() => undefined);
      throw new Error("Local OpenAI: refused HTTP redirect from loopback endpoint");
    }
    if (res.ok) {
      return { res, started };
    }

    // UNBOUNDED on purpose: adaptDialect parses this document, and a bound
    // applied here would hand its parse a truncated body with an elision
    // marker on the end. The bound goes on at the throw, below.
    // `readBody` rather than `rawText` so the channel can tell a body that
    // arrived from one that could not be read; `detail` collapses the two the
    // way `rawText` always did, which keeps the thrown string byte-identical.
    const body = await readBody(res);
    const detail = body.read ? body.text : "<no body>";
    const next = adaptDialect(res.status, detail, dialect);
    if (!next) {
      // The raw copy reaches the channel before the bound builds the throw, so
      // the toast's "the full message is in the output channel" is true again
      // (roadmap item 69). Logged HERE rather than at the read: a 400 that
      // teaches the dialect is not a failure, and a channel line for every
      // successful dialect probe would be noise, not diagnostics.
      config.log?.(
        body.read
          ? channelBodyLine(config.transport, res.status, body.text)
          : channelUnreadLine(config.transport, res.status),
      );
      // Surface the provider's own message (invalid key, unknown model, quota):
      // it is the actionable half. The key is never in the body we send back.
      if (local) {
        throw new HttpStatusError(
          LOCAL_OPENAI,
          res.status,
          `Local OpenAI ${res.status} ${boundBody(res.statusText)}: ${boundBody(detail)}`,
        );
      }
      throw new HttpStatusError(
        "cloud",
        res.status,
        `Cloud ${res.status} ${boundBody(res.statusText)}: ${boundBody(detail)}`,
      );
    }
    learnedDialects.set(key, next);
    dialect = next;
  }
}

// The whole assembled fn-gen prompt is one user turn: prompt.ts already carries
// the instruction, so there is no separate system message - the same "the
// prompt is the prompt" identity the local path holds.
function chatBody(params: InstructGenerateParams, dialect: ChatDialect): Record<string, unknown> {
  return {
    model: params.model,
    messages: [{ role: "user", content: params.prompt }],
    stream: true,
    [dialect.tokenParam]: params.maxTokens,
    ...(dialect.sendTemperature ? { temperature: params.temperature } : {}),
    // REASONING, WHEN THE USER ASKED FOR IT, and never otherwise.
    //
    // `think` carries the local backend's vocabulary; on this dialect the field
    // is `reasoning_effort`. The mapping is only two cases because only two
    // things are universal: `false` means "off", and a STRING is the provider's
    // own level passed through untouched. `true` sends nothing, because "on" has
    // no portable spelling here - the newest generation accepts ONLY `none`, so
    // a guessed `high` would 400 the round.
    //
    // OMITTED BY DEFAULT, which matters: an unsent field always works, and the
    // shared pipeline already rejects a `length` finish as truncated rather than
    // splicing a half-written body, so a model reasoning on its own default
    // fails honestly rather than silently.
    //
    // Measured 2026-08-29 against gpt-5.6: all three variants reason by DEFAULT
    // (424-638 reasoning tokens on a prompt built to force it) and
    // `reasoning_effort: "none"` takes every one of them to zero and roughly
    // halves the latency. `"minimal"` is refused outright - the API states the
    // only supported value is `none` - which is exactly why this passes a string
    // through instead of choosing one.
    ...reasoningField(params.think),
  };
}

function abortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function withTrailingSlash(base: string): string {
  return base.endsWith("/") ? base : base + "/";
}
