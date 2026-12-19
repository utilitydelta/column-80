/**
 * Honest fit (session-v97 goal Invariant 5, G11): a managed setup counts as
 * working only when the evidence says it runs on the GPU, not when it merely
 * loaded. "Loaded is not fits" (spikes/README.md): one config passed `/health`
 * and then OOMed on its first request; a missing cudart falls back to the CPU
 * with no error at all.
 *
 * The checks, in order, each with a `[runtime]` line:
 *   devices     `llama-server --list-devices` names at least one CUDA device
 *   generation  readiness = `/health` 200 `{"status":"ok"}` (never `/v1/models`)
 *   residency   (Linux) the gen server's pid holds >= `row.weightMiB` in
 *               `nvidia-smi --query-compute-apps`
 *   generation  one real streamed `/v1/chat/completions` (64 tokens, reasoning off)
 *   fim         with autocomplete, the FIM server is ready and one real `/infill` succeeds
 *   speed       tok/s after the first token >= 2x the row's CPU-only tok/s
 * A result under 0.8x the row's measured tok/s stays ok and sets `belowMeasured`.
 *
 * Every effect is injected (`deps`), so each failure shape is testable headless.
 */
import type { CatalogueRow } from "./catalogue";
import { probeCommandRunner } from "./hardware";
import type { ProbeCommandResult } from "./hardware";
import { INFILL_WIRE, infillBody, sseWire } from "./llamaInfill";
import { isLocalOpenAiBase } from "./loopback";
import { FIM_SAMPLER, FIM_SILENCE, streamEvents } from "./ollama";
import type { SilenceBound, StreamEvent } from "./ollama";

export interface Device {
  id: string;
  name: string;
  totalMiB?: number;
}

/** `llama-server --list-devices` stdout to its CUDA devices. `(none)`, log
 *  chatter and other backends' devices give nothing. Never throws. Measured
 *  shape (b13435, RTX 5080): `  CUDA0: NVIDIA GeForce RTX 5080 (15830 MiB, 15314 MiB free)`. */
export function parseListDevices(stdout: string): Device[] {
  const out: Device[] = [];
  if (typeof stdout !== "string") {
    return out;
  }
  for (const raw of stdout.split("\n")) {
    const m = /^\s*(CUDA\d+):\s*(.*?)\s*$/.exec(raw.replace(/\r$/, ""));
    if (m === null) {
      continue;
    }
    let name = m[2];
    let totalMiB: number | undefined;
    const mem = /^(.*?)\s*\((\d+)\s*MiB\b[^)]*\)$/.exec(name);
    if (mem !== null) {
      name = mem[1];
      totalMiB = Number(mem[2]);
    }
    if (name === "") {
      continue;
    }
    out.push({ id: m[1], name, ...(totalMiB !== undefined ? { totalMiB } : {}) });
  }
  return out;
}

/** `nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader,nounits`
 *  stdout to rows. `[N/A]` memory (Windows under WDDM), a non-positive pid and
 *  any other garbage line are skipped. Never throws. */
export function parseComputeApps(stdout: string): Array<{ pid: number; usedMiB: number }> {
  const out: Array<{ pid: number; usedMiB: number }> = [];
  if (typeof stdout !== "string") {
    return out;
  }
  for (const raw of stdout.split("\n")) {
    const cells = raw.replace(/\r$/, "").split(",").map((c) => c.trim());
    if (cells.length !== 2 || !/^\d+$/.test(cells[0])) {
      continue;
    }
    const used = /^(\d+)(\s*MiB)?$/i.exec(cells[1]);
    const pid = Number(cells[0]);
    if (used === null || !Number.isSafeInteger(pid) || pid <= 0) {
      continue;
    }
    out.push({ pid, usedMiB: Number(used[1]) });
  }
  return out;
}

/** The G11(c) floor: twice the row's measured CPU-only tok/s; undefined when unmeasured. */
export function tokSFloor(row: CatalogueRow): number | undefined {
  return row.cpuOnlyTokS === undefined ? undefined : 2 * row.cpuOnlyTokS;
}

/** Under this fraction of the row's measured tok/s, the result is flagged. */
export const BELOW_MEASURED_FRACTION = 0.8;

/** Windows only: under this fraction of the row's measured tok/s the model is
 *  taken to have spilled into system RAM, and the setup fails. Windows cannot
 *  show per-process VRAM, and its driver spills silently instead of failing, so
 *  speed is the evidence. A spill runs several times slower; a smaller card of
 *  the same band runs at roughly 0.6-0.8x. A ratifiable default. */
export const WINDOWS_SPILL_FRACTION = 0.35;

/** The fix for a Windows spill, named in every failure that points at one. */
export function windowsSpillFix(exe: string): string {
  return `Windows moved part of the model into system RAM. Open NVIDIA Control Panel → Manage 3D settings → Program settings, add ${exe}, set CUDA – Sysmem Fallback Policy to Prefer No Sysmem Fallback, close other GPU-heavy apps, then run Set Up Models again`;
}

/** `nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits`
 *  stdout to the MiB in use on every device, summed. Undefined when no line parses. */
export function parseGpuMemoryUsed(stdout: string): number | undefined {
  let used: number | undefined;
  for (const raw of (typeof stdout === "string" ? stdout : "").split("\n")) {
    const m = /^\s*(\d+)\s*(?:MiB)?\s*,/i.exec(raw);
    if (m !== null) {
      used = (used ?? 0) + Number(m[1]);
    }
  }
  return used;
}

export type VerifyStage = "devices" | "readiness" | "residency" | "generation" | "fim" | "speed";

export interface VerifyResult {
  ok: boolean;
  stage: VerifyStage;
  tokS?: number;
  fimMs?: number;
  reason?: string;
  belowMeasured?: boolean;
}

/** Runs a command with extra environment variables; rejects when it cannot be
 *  spawned, resolves with the exit code otherwise. */
export type VerifyCommandFn = (command: string, args: string[], env?: Record<string, string>) => Promise<ProbeCommandResult>;

export interface VerifyInput {
  /** `linux-x64` etc.; the residency check runs on Linux only. */
  platformKey: string;
  /** The gen server's pid, for the residency check (Linux). */
  genPid?: number;
  /** The gen server's root, e.g. `http://127.0.0.1:41234` (a trailing `/v1` is dropped). */
  genBase: string;
  /** The FIM server's root; required with autocomplete. */
  fimBase?: string;
  row: CatalogueRow;
  autocomplete: boolean;
  /** The llama-server binary, for `--list-devices`. */
  exe: string;
  /** Its environment over the inherited one (`LaunchSpec.env`: LD_LIBRARY_PATH). */
  env: Record<string, string>;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

export interface VerifyDeps {
  runCommand?: VerifyCommandFn;
  fetch?: typeof fetch;
  now?: () => number;
  /** How long a server may take to report ready. Default 120 s. */
  readyTimeoutMs?: number;
  /** The wait between `/health` polls. Default a real 250 ms timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** A server root: no trailing slash, no trailing `/v1`. */
function serverRoot(base: string): string {
  return base.replace(/\/+$/, "").replace(/\/v1$/, "");
}

const DEFAULT_READY_MS = 120_000;
const COMMAND_TIMEOUT_MS = 15_000;
/** No single `/health` attempt waits longer than this. */
const HEALTH_ATTEMPT_MS = 5000;
const HEALTH_POLL_MS = 250;
/** The verify generation must not hang the setup: generous, it covers a first
 *  request that warms CUDA graphs. */
const VERIFY_SILENCE: SilenceBound = { firstDataMs: 120_000, stallMs: 30_000 };
const VERIFY_PROMPT =
  "Write a TypeScript function `parseDuration(s: string): number` that parses strings like '1h30m', '45s', '2h' into milliseconds. Return only the code.";

const defaultRun: VerifyCommandFn = (command, args, env) =>
  probeCommandRunner(COMMAND_TIMEOUT_MS, env === undefined ? undefined : { ...process.env, ...env })(command, args);

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Polls `<base>/health` until it answers 200 `{"status":"ok"}`; `/v1/models`
 *  answers while a model is still loading and is never readiness. */
export async function waitHealthy(
  base: string,
  opts: { fetch?: typeof fetch; now?: () => number; sleep?: (ms: number) => Promise<void>; timeoutMs: number; signal?: AbortSignal },
): Promise<{ ok: true } | { ok: false; last: string }> {
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + opts.timeoutMs;
  let last = "no answer";
  for (;;) {
    if (opts.signal?.aborted) {
      return { ok: false, last: "cancelled" };
    }
    try {
      // Each attempt is bounded too: a server that accepts the connection and
      // never answers must not outlast the readiness deadline.
      const attemptMs = Math.max(1, Math.min(HEALTH_ATTEMPT_MS, deadline - now()));
      const bounds = [AbortSignal.timeout(attemptMs), ...(opts.signal ? [opts.signal] : [])];
      const res = await fetchImpl(new URL("health", base.endsWith("/") ? base : `${base}/`), {
        signal: AbortSignal.any(bounds),
        // Loopback only: a redirect is an error, never followed off the machine.
        redirect: "error",
      });
      const text = await res.text().catch(() => "");
      let status: unknown;
      try {
        status = (JSON.parse(text) as { status?: unknown }).status;
      } catch {
        status = undefined;
      }
      if (res.status === 200 && status === "ok") {
        return { ok: true };
      }
      last = `HTTP ${res.status} ${text.slice(0, 120)}`;
    } catch (err) {
      last = message(err);
    }
    if (now() >= deadline) {
      return { ok: false, last };
    }
    await sleep(HEALTH_POLL_MS);
  }
}

/** One verify chat request, as it was read. */
interface ChatRun {
  text: string;
  complete: boolean;
  chunks: number;
  firstAt?: number;
  endAt?: number;
  /** `usage.completion_tokens`. */
  usage?: number;
  /** llama-server's final-chunk `timings.predicted_per_second` / `predicted_n`. */
  serverTokS?: number;
  serverTokens?: number;
}

/** The warm-up request's length: enough to pay the first request's one-time cost. */
const VERIFY_WARMUP_TOKENS = 16;
/** The measured request's length. */
const VERIFY_MEASURE_TOKENS = 128;

export async function verifySetup(input: VerifyInput, deps: VerifyDeps = {}): Promise<VerifyResult> {
  const log = input.log ?? (() => undefined);
  const run = deps.runCommand ?? defaultRun;
  const now = deps.now ?? Date.now;
  const signal = input.signal ?? new AbortController().signal;
  const row = input.row;
  const fail = (stage: VerifyStage, reason: string, extra: Partial<VerifyResult> = {}): VerifyResult => {
    log(`[runtime] verify ${row.id} failed at ${stage}: ${reason}`);
    return { ok: false, stage, reason, ...extra };
  };

  // Loopback only (Invariant 4): the same gate as the local-openai provider,
  // before any request. A managed server is always on 127.0.0.1.
  for (const [which, base] of [["model", input.genBase], ["autocomplete", input.fimBase]] as const) {
    if (base !== undefined && !isLocalOpenAiBase(base)) {
      return fail("readiness", `the ${which} server ${base} is not a loopback address`);
    }
  }
  const genBase = serverRoot(input.genBase);
  const fimBase = input.fimBase === undefined ? undefined : serverRoot(input.fimBase);
  const linux = input.platformKey.startsWith("linux");
  const windows = input.platformKey.startsWith("win32");

  // (a) devices. Every failure here reads as the CPU case, because that is what
  // a server that cannot see a CUDA device does: it runs anyway, on the CPU.
  const CPU = "running on CPU: no CUDA device";
  let devices: Device[];
  try {
    const r = await run(input.exe, ["--list-devices"], input.env);
    if (r.exitCode !== 0) {
      return fail("devices", `${CPU}: llama-server --list-devices exited ${r.exitCode}`);
    }
    devices = parseListDevices(r.stdout);
  } catch (err) {
    return fail("devices", `${CPU}: could not run llama-server --list-devices: ${message(err)}`);
  }
  if (devices.length === 0) {
    return fail("devices", CPU);
  }
  log(`[runtime] verify ${row.id} devices: ${devices.map((d) => `${d.id} ${d.name}${d.totalMiB !== undefined ? ` ${d.totalMiB} MiB` : ""}`).join("; ")}`);

  // Readiness before anything that needs a loaded model.
  const readyMs = deps.readyTimeoutMs ?? DEFAULT_READY_MS;
  const notReady = (last: string): string => `the server did not become ready in ${Math.round(readyMs / 1000)} s: /health ${last}`;
  const genReady = await waitHealthy(genBase, { fetch: deps.fetch, now, sleep: deps.sleep, timeoutMs: readyMs, signal });
  if (!genReady.ok) {
    return fail("readiness", notReady(genReady.last));
  }
  log(`[runtime] verify ${row.id} ready: /health ok`);

  // (b) residency, Linux only: Windows reads per-process VRAM as [N/A] under WDDM.
  const SPILL = "spilled or not on the GPU";
  if (linux) {
    if (input.genPid === undefined) {
      return fail("residency", `${SPILL}: no server pid to look for in the GPU's process list`);
    }
    let apps: Array<{ pid: number; usedMiB: number }>;
    try {
      const r = await run("nvidia-smi", ["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"]);
      if (r.exitCode !== 0) {
        return fail("residency", `${SPILL}: nvidia-smi exited ${r.exitCode}`);
      }
      apps = parseComputeApps(r.stdout);
    } catch (err) {
      return fail("residency", `${SPILL}: could not run nvidia-smi: ${message(err)}`);
    }
    // One row per GPU the process touches: a split model holds the sum.
    const mine = apps.filter((a) => a.pid === input.genPid);
    if (mine.length === 0) {
      return fail("residency", `${SPILL}: pid ${input.genPid} holds no GPU memory`);
    }
    const heldMiB = mine.reduce((n, a) => n + a.usedMiB, 0);
    if (row.weightMiB !== undefined && heldMiB < row.weightMiB) {
      return fail("residency", `${SPILL}: pid ${input.genPid} holds ${heldMiB} MiB, the model needs at least ${row.weightMiB} MiB`);
    }
    log(`[runtime] verify ${row.id} residency: pid ${input.genPid} holds ${heldMiB} MiB on ${mine.length} GPU(s) (floor ${row.weightMiB ?? "unset"})`);
  } else if (windows) {
    // WDDM reports per-process VRAM as [N/A], so the device total stands in:
    // a model that never reached the GPU leaves it short of the weights.
    let usedMiB: number | undefined;
    try {
      const r = await run("nvidia-smi", ["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"]);
      usedMiB = r.exitCode === 0 ? parseGpuMemoryUsed(r.stdout) : undefined;
    } catch {
      usedMiB = undefined;
    }
    if (usedMiB === undefined) {
      log(`[runtime] verify ${row.id} residency: GPU memory unreadable on ${input.platformKey}; the speed check stands in`);
    } else if (row.weightMiB !== undefined && usedMiB < row.weightMiB) {
      return fail("residency", `${SPILL}: the GPU holds ${usedMiB} MiB in all, the model needs at least ${row.weightMiB} MiB. ${windowsSpillFix(input.exe)}`);
    } else {
      log(`[runtime] verify ${row.id} residency: the GPU holds ${usedMiB} MiB in all (floor ${row.weightMiB ?? "unset"}; per-process VRAM is not readable on Windows)`);
    }
  } else {
    log(`[runtime] verify ${row.id} residency: not checked on ${input.platformKey} (no per-process VRAM there)`);
  }

  // (c) one real generation, measured as the catalogue was: after one warm-up
  // request whose timing is discarded (the first request after a load carries
  // one-time cost: live J1 timed 76.6 tok/s cold against ~300 warm), then one
  // request of 128 tokens, temperature 0, reasoning off (bench.py, fn-gen).
  const launch = input.autocomplete && row.fim !== undefined ? row.fim.launch : row.launch;
  const model = argValue(launch, "--alias") ?? row.id;
  const withFetch = <W extends object>(w: W): W => (deps.fetch === undefined ? w : { ...w, fetch: deps.fetch });
  const chat = async (maxTokens: number): Promise<ChatRun> => {
    const run: ChatRun = { text: "", complete: false, chunks: 0 };
    const chatWire = sseWire("v1/chat/completions", "llama-server", "llama-server", (data): StreamEvent => {
      if (data === "[DONE]") {
        return { done: true };
      }
      const d = (data ?? {}) as {
        choices?: Array<{ delta?: { content?: unknown } }>;
        usage?: { completion_tokens?: unknown };
        timings?: { predicted_per_second?: unknown; predicted_n?: unknown };
        error?: unknown;
      };
      const tokens = d.usage?.completion_tokens;
      if (typeof tokens === "number" && Number.isFinite(tokens)) {
        run.usage = tokens;
      }
      const pps = d.timings?.predicted_per_second;
      if (typeof pps === "number" && Number.isFinite(pps) && pps > 0) {
        run.serverTokS = pps;
        const n = d.timings?.predicted_n;
        if (typeof n === "number" && Number.isFinite(n)) {
          run.serverTokens = n;
        }
      }
      const content = d.choices?.[0]?.delta?.content;
      return {
        ...(typeof content === "string" ? { response: content } : {}),
        ...(d.error !== undefined ? { error: d.error } : {}),
      };
    });
    // Loopback only: a redirect is an error, never followed off the machine.
    const wire = withFetch({ ...chatWire, redirect: "error" as const });
    const r = await streamEvents(
      wire,
      genBase,
      {
        model,
        messages: [{ role: "user", content: VERIFY_PROMPT }],
        max_tokens: maxTokens,
        temperature: 0,
        stream: true,
        stream_options: { include_usage: true },
        // As bench.py and the fn-gen local-openai path send.
        reasoning_effort: "none",
      },
      signal,
      () => {
        run.chunks++;
        run.firstAt ??= now();
      },
      undefined,
      VERIFY_SILENCE,
      log,
    );
    run.endAt = now();
    run.text = r.text;
    run.complete = r.complete;
    return run;
  };

  try {
    const warm = await chat(VERIFY_WARMUP_TOKENS);
    if (!warm.complete) {
      return fail("generation", "the warm-up generation ended without its done frame: the server cut the stream");
    }
    log(`[runtime] verify ${row.id} generation: warm-up done (${warm.usage ?? warm.chunks} tokens, timing discarded)`);
  } catch (err) {
    return fail("generation", `the warm-up generation failed: ${message(err)}`);
  }
  let timed: ChatRun;
  try {
    timed = await chat(VERIFY_MEASURE_TOKENS);
  } catch (err) {
    return fail("generation", `the test generation failed: ${message(err)}`);
  }
  if (!timed.complete) {
    // The spike's OOM shape: a few tokens, then the server dies without [DONE].
    return fail("generation", "the test generation ended without its done frame: the server cut the stream");
  }
  const tokens = timed.serverTokens ?? timed.usage ?? timed.chunks;
  if (timed.text === "" || timed.firstAt === undefined || tokens === 0) {
    return fail("generation", "the test generation returned no tokens");
  }
  // The server's own decode rate when it reports one; else tokens over the
  // time after the first token.
  let tokS: number | undefined;
  let source: string;
  if (timed.serverTokS !== undefined) {
    tokS = round1(timed.serverTokS);
    source = "server timings";
  } else {
    const seconds = ((timed.endAt ?? timed.firstAt) - timed.firstAt) / 1000;
    tokS = seconds > 0 ? round1(tokens / seconds) : undefined;
    source = "after the first token";
  }
  if (tokS === undefined) {
    return fail("generation", "the test generation was too short to time");
  }
  log(`[runtime] verify ${row.id} generation: ${tokens} tokens at ${tokS} tok/s (${source})`);

  // (c') one real FIM request when autocomplete is on.
  let fimMs: number | undefined;
  if (input.autocomplete) {
    if (fimBase === undefined) {
      return fail("fim", "autocomplete is on but no autocomplete server was started", { tokS });
    }
    const fimReady = await waitHealthy(fimBase, { fetch: deps.fetch, now, sleep: deps.sleep, timeoutMs: readyMs, signal });
    if (!fimReady.ok) {
      return fail("readiness", `${notReady(fimReady.last)} (the autocomplete server)`, { tokS });
    }
    try {
      const body = infillBody({
        prefix: "function add(a: number, b: number): number {\n  return ",
        suffix: "\n}\n",
        maxTokens: 16,
        temperature: 0,
        sampler: FIM_SAMPLER,
      });
      const r = await streamEvents(withFetch(INFILL_WIRE), fimBase, body, signal, undefined, undefined, FIM_SILENCE, log);
      if (!r.complete || r.text === "") {
        return fail("fim", `the test completion ${r.complete ? "came back empty" : "ended without its stop frame"}`, { tokS });
      }
      fimMs = r.totalMs;
    } catch (err) {
      return fail("fim", `the test completion failed: ${message(err)}`, { tokS });
    }
    log(`[runtime] verify ${row.id} fim: /infill answered in ${fimMs} ms`);
  }

  // Speed: the floor that tells a GPU from a silent CPU fallback.
  const floor = tokSFloor(row);
  if (floor === undefined) {
    log(`[runtime] verify ${row.id} speed: no CPU-only measurement for this row, floor not checked`);
  } else if (tokS < floor) {
    return fail("speed", `running at ${tokS} tok/s, under ${floor} tok/s (twice this model's CPU-only speed): it is not running on the GPU`, {
      tokS,
      ...(fimMs !== undefined ? { fimMs } : {}),
    });
  }
  const measured = input.autocomplete ? row.fim?.tokS : row.measured?.tokS;
  if (windows && measured !== undefined && tokS < WINDOWS_SPILL_FRACTION * measured) {
    return fail("speed", `running at ${tokS} tok/s against ${measured} measured. ${windowsSpillFix(input.exe)}`, {
      tokS,
      ...(fimMs !== undefined ? { fimMs } : {}),
    });
  }
  const belowMeasured = measured !== undefined && tokS < BELOW_MEASURED_FRACTION * measured;
  log(
    `[runtime] verify ${row.id} ok: ${tokS} tok/s` +
      (floor !== undefined ? ` (floor ${floor})` : "") +
      (measured !== undefined ? `, measured ${measured}${belowMeasured ? " - below 80% of it" : ""}` : ""),
  );
  return {
    ok: true,
    stage: "speed",
    tokS,
    ...(fimMs !== undefined ? { fimMs } : {}),
    ...(belowMeasured ? { belowMeasured: true } : {}),
  };
}
