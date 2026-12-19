import * as vscode from "vscode";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  HardwareProbe,
  ProbeCommandFn,
  ProbeHardwareOptions,
  ollamaInstalled,
  probeCommandRunner,
  probeHardware,
} from "../core/hardware";
import { hasModel, listModels, pullModel } from "../core/ollama";
import {
  TIER_TABLE,
  TierId,
  TierMemoryOptions,
  TierSelection,
  appleSiliconFallback,
  applyTier,
  computeTier,
  preferInstalledTag,
  selectionForTier,
  tierLogLine,
} from "../core/tiers";
import { isRemoteApiBase } from "../core/config";
import { readCloudConfig, readConfig, readFnGenConfig, readLocalOpenAiConfig, readTierConfig } from "./config";
import { firstLine } from "./toastText";
// The failure translator, a leaf beside `toastText.ts`. `pullModel` throws the
// same `HttpStatusError` the generation transports throw, so the download toast
// is a RENDERING problem only: the class was already known here, and nothing on
// this path could ask what it meant while the table lived inside `fnGen.ts`.
// The record is `docs/supersessions.md` S24.
import { DOWNLOAD_VOICE, httpStatusToast } from "./failureToast";
import { escapeBreaks } from "../core/errorBound";

// First-run tier flow, the modelPull pattern ported from the
// human-replay-vscode-extension's src/modelPull.ts (same author): detect
// what's missing, offer each fix as a one-click gesture the human ratifies.
// The invariant nothing here may bend: no download ever starts without a
// logged ratify event, and declining leaves the extension honest about what
// is disabled. Contract: docs/architecture/hardware-tiers.md.
//
// offerModelPull below is the ONLY caller of core's pullModel in the vscode
// layer - that sole-caller shape is what makes never-auto-pull structural,
// and the impl oracle asserts it over the source.

/** Test seams: every side effect that is not a vscode UI gesture. The UI
 *  itself is driven through vscode, which the impl oracle stubs. */
export interface FirstRunDeps {
  probe?: ProbeHardwareOptions;
  listModels?: typeof listModels;
  pull?: typeof pullModel;
  /** The `ollama --version` PATH check for startOllamaTerminal (default: real
   *  spawn). Injected so the server-down consent path is testable without a host
   *  ollama and without a real process. */
  ollamaCheck?: ProbeCommandFn;
  /** Told when the flow settles function generation on a model the running
   *  session may not be using: a download landed, or the GGUF tag stands in for
   *  an MLX build that is not there. The session re-resolves its tier on it. */
  fnGenModelChanged?: () => void;
  /** The Set Up Models entry the FIRST RUN's tier picker carries (session-v97
   *  S42, m1-surface.md B8). Asked once, after the probe and before the picker;
   *  an item puts "Set up the smartest models for this machine" at the top of the
   *  same QuickPick, so the first run still asks exactly once. Unset, or
   *  resolving to undefined: the picker is today's, byte for byte. Production
   *  wires `makeManagedOffer` from setupModels.ts. The Select Hardware Tier
   *  command never carries it. */
  managedOffer?: () => Promise<ManagedOfferItem | undefined>;
  /** Called once a tier is picked (or the flow needs no picker), before the
   *  flow writes a tier or a model. Set Up Models' "Use Ollama" leaves a
   *  managed setup here (session-v97 F11): after the pick, so Escape changes
   *  nothing, and before the writes. */
  beforeTierWrites?: () => Promise<void>;
}

/** The extra first-run picker item (B8). `open` runs Set Up Models, which owns
 *  everything after the pick, "Use Ollama (the tier picker)" included. */
export interface ManagedOfferItem {
  label: string;
  description: string;
  detail: string;
  open: () => Promise<void>;
}

/** "dismissed" when the tier picker was dismissed and the flow changed
 *  nothing; undefined otherwise. Set Up Models' "Use Ollama" reads it to undo
 *  its provider switch on Escape. */
export type TierFlowOutcome = "dismissed" | undefined;

export const FIRST_RUN_KEY = "column80.firstRunDone";
/** One automatic Set Up Models offer per host (S42): the first run's picker
 *  item or the upgraders' status-bar nudge, never both. Written up front with
 *  FIRST_RUN_KEY when a first run carries the item, so a second window that
 *  sees the first run done also sees the offer spent. */
export const SETUP_OFFER_SHOWN_KEY = "column80.setupOfferShown";

/** Contexts whose activation started a first run carrying the Set Up Models
 *  item. The upgraders' nudge reads it so one activation never offers twice,
 *  whichever registers first. */
const firstRunOfferThisSession = new WeakSet<object>();

export function firstRunOfferedThisSession(context: vscode.ExtensionContext): boolean {
  return firstRunOfferThisSession.has(context);
}

// Honest one-liners per tier for the QuickPick; package.json's
// enumDescriptions carry the same facts for the settings UI.
const TIER_DESCRIPTIONS: Record<TierId, string> = {
  "24gb": "24GB+ VRAM: both models run fully on the GPU (untested)",
  "16gb-large-ram": "16GB VRAM, 32GB+ RAM: the 30B generation model, partly on the GPU, beside the tab completion model",
  "16gb-low-ram": "12-16GB VRAM or low RAM: a smaller 14B generation model",
  "below-12gb": "Below 12GB or no GPU: tab completion only, function generation disabled",
};

// With fimMode off no FIM model sits beside the generation model, so no row may
// promise tab completion. The 30B still overflows a 16GB card: partly on the
// GPU. Below 12GB the tier runs only FIM, so with FIM off it runs nothing.
const TIER_DESCRIPTIONS_FIM_OFF: Record<TierId, string> = {
  ...TIER_DESCRIPTIONS,
  "24gb": "24GB+ VRAM: the 27B generation model runs fully on the GPU (tab completion off, untested)",
  "16gb-large-ram": "16GB VRAM, 32GB+ RAM: the 30B generation model, partly on the GPU (tab completion off)",
  "below-12gb": "Below 12GB or no GPU: function generation disabled and tab completion off, so nothing runs",
};

// A tier forced by the hardwareTier setting: the row supplies the model
// facts; the message names the SETTING as the reason, because the honest
// explanation for a disabled override is the human's own choice, not a
// hardware claim computeTier never made. The row's think flag and, on a Mac,
// its MLX build come with it: a forced tier is still this machine.
function overrideSelection(id: TierId, opts?: TierMemoryOptions): TierSelection {
  const selection = selectionForTier(id, opts);
  if (selection.fnGenEnabled) {
    return selection;
  }
  return {
    ...selection,
    message: `Function generation is off: the hardware tier is set to ${id}. Run "Column 80: Select Hardware Tier" to change it.`,
  };
}

/** The channel line for a session that runs the GGUF tag because the MLX build
 *  is not downloaded. */
const ggufInUseLine = (gguf: string, mlx: string): string =>
  `[carve] fn-gen uses ${gguf}: ${mlx} is not downloaded on this machine. Run "Column 80: Select Hardware Tier" to download it.`;

/** Resolve the effective tier for this session: the hardwareTier setting when
 *  overridden, else computeTier over a fresh probe. Emits the [carve] probe
 *  and tier evidence lines.
 *
 *  `list` reads the local catalogue, and only when the tier took an MLX build:
 *  a Mac that has the GGUF tag and not the MLX one runs the GGUF tag rather than
 *  a model that is not there. Without it the selection stands as computed. */
export async function resolveTier(
  output: vscode.OutputChannel,
  probeOpts?: ProbeHardwareOptions,
  list?: (apiBase: string) => Promise<string[] | undefined>,
): Promise<{ probe: HardwareProbe; selection: TierSelection; catalogueUnknown: boolean }> {
  // The probe always runs - it is one process spawn and its evidence line
  // renders real values even when an override skips it for selection.
  const probe = await probeHardware({ ...probeOpts, log: (line) => output.appendLine(line) });
  const tierConfig = readTierConfig();
  // fimMode off releases the carve: no FIM model needs room beside the 30B.
  const fimEnabled = readConfig().fimMode !== "off";
  const memory: TierMemoryOptions = { unifiedMemory: probe.unifiedMemory, fimEnabled };
  if (tierConfig.hardwareTier === "auto") {
    // The probe's own verdict on whether the model shares one pool with the
    // toolchain rides through, for the one thing that hangs on it: no CUDA layer
    // carve on Metal.
    const selection = computeTier(probe.vramMB, probe.ramMB, memory);
    output.appendLine(tierLogLine(selection, probe.vramMB, probe.ramMB, "auto", { fimEnabled }));
    return { probe, ...(await installedTag(selection, output, list)) };
  }
  const selection = overrideSelection(tierConfig.hardwareTier, memory);
  output.appendLine(tierLogLine(selection, probe.vramMB, probe.ramMB, "override", { fimEnabled }));
  return { probe, ...(await installedTag(selection, output, list)) };
}

/** `catalogueUnknown` is true only when the catalogue was asked and did not
 *  answer: the MLX tag then stands on no evidence, and the caller checks again
 *  before a model call. */
async function installedTag(
  selection: TierSelection,
  output: vscode.OutputChannel,
  list: ((apiBase: string) => Promise<string[] | undefined>) | undefined,
): Promise<{ selection: TierSelection; catalogueUnknown: boolean }> {
  if (list === undefined || appleSiliconFallback(selection) === undefined) {
    return { selection, catalogueUnknown: false };
  }
  // The FIM host is the local server, the same catalogue the first-run flow
  // reads to decide what is downloaded.
  const models = await list(readConfig().apiBase);
  const mlx = selection.fnGenModel as string;
  if (models === undefined) {
    output.appendLine(
      `[carve] fn-gen model not checked: the Ollama server did not answer, so ${mlx} stands and Column 80 will check again shortly`,
    );
    return { selection, catalogueUnknown: true };
  }
  const out = preferInstalledTag(selection, models);
  if (out.fnGenModel !== mlx) {
    output.appendLine(ggufInUseLine(out.fnGenModel as string, mlx));
  }
  return { selection: out, catalogueUnknown: false };
}

/** Write the picked tier at Global. A workspace or folder value outranks
 *  Global, so the write can take and change nothing; re-read the effective
 *  value and say where the override lives instead of leaving the pick silent. */
async function writeTierSetting(value: TierId | "auto", output: vscode.OutputChannel): Promise<void> {
  await vscode.workspace
    .getConfiguration("column80")
    .update("hardwareTier", value, vscode.ConfigurationTarget.Global);
  const effective = readTierConfig().hardwareTier;
  if (effective === value) {
    return;
  }
  output.appendLine(`[carve] hardwareTier wrote ${value} at Global but effective value is ${effective} (overridden in another scope)`);
  void vscode.window.showWarningMessage(
    "Column 80: a workspace or folder setting still sets column80.hardwareTier. Change it there.",
  );
}

/** Probe -> offer the computed tier as the default -> let the human override
 *  -> persist the pick -> offer ratified pulls for whatever the tier needs
 *  and disk lacks. Runs once per install (globalState-gated) and on demand
 *  via column80.selectHardwareTier. */
export async function runFirstRunFlow(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: FirstRunDeps = {},
): Promise<TierFlowOutcome> {
  void context;
  const fimConfig = readConfig();
  const fimEnabled = fimConfig.fimMode !== "off";
  const cloud = readCloudConfig();
  const localOpenAi = readLocalOpenAiConfig();
  // Only when nothing above claimed fn-gen: a leftover remote apiBase under
  // local-openai or a cloud provider is not the backend, and logging it as one
  // would name two backends on one run.
  const remoteHost =
    !cloud && localOpenAi === undefined && isRemoteApiBase(readFnGenConfig().apiBase)
      ? readFnGenConfig().apiBase
      : undefined;
  // The evidence line for a fn-gen backend that is not local Ollama; undefined
  // means fn-gen runs on this box's Ollama and this flow owns its model.
  const backend: string | undefined =
    cloud
      ? // "no local fn-gen model pull", not "no local pull": on the FIM-on arm the
        // FIM model is still pulled. Every backend line carries the same wording
        // deliberately, so the reading stays stable.
        `[carve] fn-gen backend=cloud provider=${cloud.provider} (no local fn-gen model pull)`
      : localOpenAi !== undefined
        ? `[carve] fn-gen backend=local-openai host=${localOpenAi.baseUrl || "(unset)"} (no local fn-gen model pull)`
        : remoteHost !== undefined
          ? `[carve] fn-gen backend=remote host=${remoteHost} (no local fn-gen model pull)`
          : undefined;

  // FIM off and fn-gen served by something other than local Ollama: this flow
  // has nothing to probe, pick or pull, so it touches neither nvidia-smi nor
  // the Ollama server. The re-resolve still runs, so "Select Hardware Tier"
  // after starting a local server reconnects the session.
  if (!fimEnabled && backend !== undefined) {
    output.appendLine("[carve] fim=off (no FIM model pull)");
    output.appendLine(backend);
    output.appendLine("[carve] no local Ollama models needed; skipping hardware tier picker and Ollama readiness check");
    await deps.beforeTierWrites?.();
    deps.fnGenModelChanged?.();
    return;
  }

  const probe = await probeHardware({ ...deps.probe, log: (line) => output.appendLine(line) });
  const memory: TierMemoryOptions = { unifiedMemory: probe.unifiedMemory, fimEnabled };
  const computed = computeTier(probe.vramMB, probe.ramMB, memory);
  output.appendLine(tierLogLine(computed, probe.vramMB, probe.ramMB, "auto", { fimEnabled }));

  const extra = deps.managedOffer === undefined ? undefined : await managedOfferItem(deps.managedOffer, output);
  const picked = await pickTier(computed, fimEnabled, extra);
  if (picked === "setup") {
    // Set Up Models from the first run's one ask; it runs the tier flow itself
    // if the user picks Ollama there.
    await extra?.open();
    return;
  }
  if (picked === undefined) {
    return "dismissed"; // dismissed: change nothing, ask nothing
  }
  await deps.beforeTierWrites?.();
  let selection = computed;
  if (picked === "auto" && readTierConfig().hardwareTier !== "auto") {
    // The detected row says it stays on auto, so an earlier override goes back to auto.
    await writeTierSetting("auto", output);
  }
  if (picked !== "auto") {
    // An explicit pick persists; accepting the computed default keeps
    // hardwareTier "auto" so a hardware change re-adapts.
    await writeTierSetting(picked, output);
    selection = overrideSelection(picked, memory);
    output.appendLine(tierLogLine(selection, probe.vramMB, probe.ramMB, "override", { fimEnabled }));
  }

  // A non-local fn-gen backend detaches function generation from local
  // hardware: the VRAM tier still governs FIM, but the "needs 12GB" story is
  // false for it, so the local disabled message is suppressed and no fn-gen
  // model is pulled. The provider's own checks live in buildFnGenService.
  //
  // A remote Ollama is one of those, and for a sharper reason: this flow is
  // where "no usable GPU detected" actually reaches the user. buildFnGenService
  // grew its remote arm and this function did not, so a laptop pointed at an
  // answering GPU server was told the tier was disabled while the service came
  // up enabled. Roadmap item 19 is that sentence.
  if (backend !== undefined) {
    output.appendLine(backend);
  }
  // The FIM-on twin of the short-circuit's reconnect: a local OpenAI server
  // started after activation is picked up by re-running Select Hardware Tier,
  // and re-picking the same tier writes no setting, so nothing else would
  // rebuild the service. Once, and only past the picker: a dismissal returned
  // above and changes nothing.
  if (localOpenAi !== undefined) {
    deps.fnGenModelChanged?.();
  }
  const localFnGen = backend === undefined;

  if (localFnGen && !selection.fnGenEnabled) {
    // Channel only: the pick row already said generation is off, and Generate Function Body
    // refuses with the tier sentence when pressed.
    output.appendLine(`[carve] fn-gen disabled: ${selection.message}`);
  }
  if (!fimEnabled) {
    output.appendLine("[carve] fim=off (no FIM model pull)");
  }

  // What this flow can check or pull, decided before any server is asked, so a
  // run that needs nothing never dials Ollama.
  //
  // Every entry is local, in every arm. A non-local backend pushes no fn-gen
  // row: `applyTier` would name the LOCAL VRAM row's model, and `offerModelPull`
  // targets the host it is given, so a remote arm used to offer to download
  // this box's tier model onto somebody else's server. FIM's entry is right on
  // every arm because FIM's host is local whatever apiBase says (goal amendment
  // A), so on the remote arm the FIM entry is the only pull this flow makes.
  const fnGenConfig = applyTier(readFnGenConfig(), selection, readTierConfig().explicitFnGenModel);
  const needed: { model: string; why: string; fnGen: boolean }[] = [];
  if (fimEnabled) {
    needed.push({ model: fimConfig.model, why: "tab completion needs its model", fnGen: false });
  }
  if (localFnGen && selection.fnGenEnabled) {
    needed.push({
      model: fnGenConfig.model,
      why: "function generation needs its model",
      fnGen: true,
    });
  }
  if (needed.length === 0) {
    output.appendLine("[carve] no local Ollama models needed; skipping Ollama readiness check");
    return;
  }

  // Model availability. One listModels call answers both "is the server up"
  // and "what is pulled" (the donor's readiness-check shape), aimed at the FIM
  // host because every model above is local.
  const list = deps.listModels ?? listModels;
  const models = await list(fimConfig.apiBase);
  if (models === undefined) {
    // No stranded flow: the branch that cannot finish names the
    // one-click way back in - the same gesture the decline path names - in
    // the notification AND the channel.
    const wayBack = `Once the server is up, run "Column 80: Select Hardware Tier" to finish model setup.`;
    const choice = await vscode.window.showWarningMessage(
      `Column 80: the Ollama server is not answering, so models cannot be checked or downloaded. ${wayBack}`,
      "Start ollama serve",
    );
    if (choice === "Start ollama serve") {
      await startOllamaTerminal(output, deps.ollamaCheck);
    }
    output.appendLine(`[carve] tier flow incomplete: server down. ${wayBack}`);
    return;
  }

  for (const need of needed) {
    if (hasModel(models, need.model)) {
      continue;
    }
    // Same host the catalogue above came from, and that coupling is the point:
    // `hasModel` decided this model is absent FROM THAT LIST, so pulling it
    // anywhere else answers a question nobody asked. On the local arm this is
    // byte-identical to the fn-gen base; on the remote arm it is the fix.
    const outcome = await offerPull(fimConfig.apiBase, need.model, output, need.why, deps);
    if (outcome === "landed" && need.fnGen) {
      // Only a Mac's tag depends on what is installed. Anywhere else the
      // selection is already right, and a rebuild repeats the tier block.
      if (appleSiliconFallback(selection) !== undefined) {
        deps.fnGenModelChanged?.();
      }
      continue;
    }
    const gguf = need.fnGen && need.model === selection.fnGenModel ? appleSiliconFallback(selection) : undefined;
    const standIn =
      gguf === undefined ? "none" : await ggufStandsIn(gguf, need.model, outcome, models, fimConfig.apiBase, output, deps);
    if (standIn === "landed") {
      deps.fnGenModelChanged?.();
    }
    // A GGUF tag already on disk is the one the session resolved at activation
    // from this same catalogue, so it needs no refresh.
    if (standIn !== "none") {
      continue;
    }
    if (outcome !== "landed" && need.fnGen) {
      // Declining leaves the extension honest: what is missing, what that
      // disables, and the one-click that fixes it. A failed pull already
      // toasted the same fix, so this one stays on the channel.
      const message = `Function generation is disabled until ${need.model} is downloaded. Run "Column 80: Select Hardware Tier" for the one-click download.`;
      output.appendLine(`[carve] fn-gen disabled: ${message}`);
      if (outcome !== "failed") {
        void vscode.window.showInformationMessage(`Column 80: ${message}`);
      }
    }
  }
}

/** The MLX build did not land. The GGUF tag of the same model stands in when it
 *  is already on disk; when it is not and the MLX pull FAILED, it is offered
 *  once, because the offer is the consent and an 18GB download never starts
 *  without one. A declined MLX offer is not a reason to offer another 18GB. */
async function ggufStandsIn(
  gguf: string,
  mlx: string,
  outcome: PullOutcome,
  models: string[],
  apiBase: string,
  output: vscode.OutputChannel,
  deps: FirstRunDeps,
): Promise<"on-disk" | "landed" | "none"> {
  if (hasModel(models, gguf)) {
    output.appendLine(ggufInUseLine(gguf, mlx));
    return "on-disk";
  }
  if (outcome !== "failed") {
    return "none";
  }
  // The pull-failed line above already names the MLX tag and why; this offer
  // names it again only so the prompt reads on its own.
  const why = `${mlx} did not download, so function generation can use ${gguf} instead`;
  return (await offerPull(apiBase, gguf, output, why, deps)) === "landed" ? "landed" : "none";
}

// The computed tier leads as the preselected default; every tier stays
// pickable as an override, described honestly (24gb says provisional).
/** A seam that throws must not cost the user the tier picker: no item. */
async function managedOfferItem(
  offer: () => Promise<ManagedOfferItem | undefined>,
  output: vscode.OutputChannel,
): Promise<ManagedOfferItem | undefined> {
  try {
    return await offer();
  } catch (err) {
    output.appendLine(`[setup] first-run offer failed: ${escapeBreaks(String(err))}`);
    return undefined;
  }
}

async function pickTier(
  computed: TierSelection,
  fimEnabled: boolean,
  extra?: ManagedOfferItem,
): Promise<TierId | "auto" | "setup" | undefined> {
  type Item = vscode.QuickPickItem & { value: TierId | "auto" | "setup" };
  const descriptions = fimEnabled ? TIER_DESCRIPTIONS : TIER_DESCRIPTIONS_FIM_OFF;
  const items: Item[] = [
    ...(extra === undefined
      ? []
      : [{ label: extra.label, description: extra.description, detail: extra.detail, value: "setup" as const }]),
    {
      label: `$(check) Use detected tier: ${computed.id}`,
      // computeTier only ever emits a TierId; the "cloud" selection is
      // synthesized past this local-only flow and never reaches pickTier.
      detail: descriptions[computed.id as TierId],
      description: "recommended: stays on auto, so a hardware change is picked up",
      value: "auto",
    },
    ...TIER_TABLE.map((row) => ({
      label: row.id,
      detail: descriptions[row.id],
      description: row.id === computed.id ? "detected" : "override",
      value: row.id,
    })),
  ];
  const pick = await vscode.window.showQuickPick(items, {
    title: "Column 80: hardware tier",
    placeHolder: "Which models should this machine run? The detected tier is usually right.",
  });
  return pick?.value;
}

type PullOutcome = "landed" | "declined" | "cancelled" | "failed";

/** One-click ratified download; true when the model landed. */
export async function offerModelPull(
  apiBase: string,
  model: string,
  output: vscode.OutputChannel,
  why: string,
  deps: FirstRunDeps = {},
): Promise<boolean> {
  return (await offerPull(apiBase, model, output, why, deps)) === "landed";
}

/** One-click ratified download. The Download click logs
 *  `[carve] pull ratified` BEFORE the request starts; decline logs
 *  `[carve] pull declined` and changes nothing. */
async function offerPull(
  apiBase: string,
  model: string,
  output: vscode.OutputChannel,
  why: string,
  deps: FirstRunDeps = {},
): Promise<PullOutcome> {
  output.appendLine(`[carve] pull offered model=${model} why=${why}`);
  const choice = await vscode.window.showInformationMessage(
    `Column 80: ${why}. Download ${model}?`,
    "Download",
  );
  if (choice !== "Download") {
    output.appendLine(`[carve] pull declined model=${model}`);
    return "declined";
  }
  // The trust contract's ordering: the ratify line is on the record before
  // any request starts, so a pull line without a ratify line above it is a
  // bug by definition.
  output.appendLine(`[carve] pull ratified model=${model}`);
  const pull = deps.pull ?? pullModel;
  const started = Date.now();
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Column 80: downloading ${model}…`,
        cancellable: true,
      },
      async (progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        let reported = 0;
        await pull(apiBase, model, controller.signal, (fraction, status) => {
          if (fraction === undefined) {
            progress.report({ message: status });
            return;
          }
          const pct = Math.floor(fraction * 100);
          progress.report({ increment: pct - reported, message: `${pct}%` });
          reported = pct;
        }, (line) => output.appendLine(line));
      },
    );
    output.appendLine(`[carve] pull done model=${model} ms=${Date.now() - started}`);
    return "landed";
  } catch (err) {
    if (isAbort(err)) {
      output.appendLine(`[carve] pull cancelled model=${model}`);
      return "cancelled";
    }
    // ESCAPED. This sink IS a real `OutputChannel`, which renders one row per
    // line break, and the tail of the transport's throw is the registry's own
    // 500 body - so unescaped, a hostile registry writes its own `[carve]` rows
    // beside the product's (scrap S58-2). The escape runs outside the 400-char
    // bound below, so a break-heavy body renders up to about six times that on
    // one row; the whole raw copy is on the `[http-body]` line anyway.
    output.appendLine(`[carve] pull failed model=${model}: ${escapeBreaks(errorText(err))}`);
    // The channel line above carries the BOUNDED error, the same 400 chars the
    // toast shortens: `errorText` reads a message the transport already bounded
    // (roadmap item 63). What makes the toast's closing sentence true is the
    // separate `[http-body] ollama-pull <status> ...` line the transport writes
    // when the body arrives, which holds the raw server response up to the cap
    // (roadmap item 69, ruled 2026-08-22). The toast stays one line.
    // A CLASSIFIED status gets the same sentence every other surface gives it.
    // The four classes are 401, 403, 429 and any 5xx, and for all four the raw
    // message this used to interpolate is the provider's own JSON envelope -
    // `Ollama 503 Service Unavailable: {"error":...}` reached the screen. An
    // unclassified status has no class sentence by S20's ruling, and there the
    // provider's message IS the next action (a 404 names the missing model), so
    // that branch keeps today's wording byte for byte.
    //
    // ONLY THE TYPED CLASS IS ASKED ABOUT, and that is a narrowing rather than
    // caution. `translateServiceReject`'s later passes match TEXT, and every
    // row they can match is a generation reject - "the model's reply contained
    // no usable code, so nothing was written". None of those sentences is true
    // of a download, and `pullModel`'s in-stream throw (`ollama.ts`, the
    // `evt.error` line) carries server-chosen text under no payload-carrier
    // head, so a hostile registry could pick one by putting the marker in its
    // error field. A status is a number the transport read off the response and
    // nothing in a body can forge it.
    //
    // `httpStatusToast`, NOT the whole translator behind an
    // `instanceof HttpStatusError` gate. The gate reads as if it enforced the
    // paragraph above and it does not: it admits every typed status, and an
    // unclassified one returns no class sentence and falls through to the
    // anchored, carrier and substring passes. A 404 reading
    // `pull failed: generation was empty after postprocess` drew a generation
    // reject's sentence here. This entry point can
    // only ever answer with a class sentence or nothing.
    //
    // AND ITS OWN CONSEQUENCE CLAUSE. The diagnosis half is the same one every
    // surface gives this class; the other half is not portable - there is no
    // gesture behind a Download click, so `DOWNLOAD_VOICE` names the command
    // that actually re-offers the download.
    void vscode.window.showWarningMessage(
      httpStatusToast(err, { ...DOWNLOAD_VOICE, consequence: `so ${model} was not downloaded` }) ??
        `Column 80: ${model} did not download (${firstLine(errorText(err))}). Run "Column 80: Select Hardware Tier" to try again. The full message is in the output channel.`,
    );
    return "failed";
  }
}

const isAbort = (err: unknown): boolean =>
  (err instanceof Error && err.name === "AbortError") || /abort/i.test(String(err));

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Start the local model server in a visible terminal - user-initiated only
 *  (ported from the donor's startOllamaTerminal). When the `ollama` CLI is not
 *  installed, "start the server" cannot succeed (the terminal would just print
 *  `command not found`), so point the user at the installer instead of launching
 *  a doomed `ollama serve`. `runOllamaCheck` is injectable for headless tests. */
export async function startOllamaTerminal(
  output: vscode.OutputChannel,
  runOllamaCheck: ProbeCommandFn = probeCommandRunner(DEFAULT_PROBE_TIMEOUT_MS),
): Promise<void> {
  if (!(await ollamaInstalled(runOllamaCheck))) {
    output.appendLine("[carve] ollama not found on PATH; pointed the user to the installer");
    const choice = await vscode.window.showErrorMessage(
      "Column 80: the ollama command was not found, so Ollama cannot be started. Install Ollama, then try again.",
      "Install Ollama",
    );
    if (choice === "Install Ollama") {
      void vscode.env.openExternal(vscode.Uri.parse("https://ollama.com/download"));
    }
    return;
  }
  const existing = vscode.window.terminals.find((t) => t.name === "Ollama");
  const terminal = existing ?? vscode.window.createTerminal({ name: "Ollama" });
  terminal.show();
  terminal.sendText("ollama serve");
  output.appendLine("[carve] started `ollama serve` in a visible terminal (user-initiated)");
}

/** Registers column80.selectHardwareTier and the activation-time
 *  first-run check: the flow runs once per install (globalState-gated);
 *  the command re-runs it on demand. deps is the same injection seam
 *  runFirstRunFlow takes (the unit suite must never touch host
 *  hardware through this path). */
export function registerFirstRun(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: FirstRunDeps = {},
): void {
  // The Set Up Models item belongs to the first run only (B8); the command is
  // the tier picker the user asked for by name.
  const commandDeps: FirstRunDeps = deps.managedOffer === undefined ? deps : { ...deps, managedOffer: undefined };
  context.subscriptions.push(
    vscode.commands.registerCommand("column80.selectHardwareTier", async () => {
      try {
        await runFirstRunFlow(context, output, commandDeps);
      } catch (err) {
        output.appendLine(`[carve] tier flow failed: ${String(err)}`);
        void vscode.window.showWarningMessage(
          "Column 80: Select Hardware Tier failed. The full message is in the output channel.",
        );
      }
    }),
  );
  if (context.globalState.get<boolean>(FIRST_RUN_KEY) !== true) {
    // Marked done up front: a flow the user dismisses still counts as the
    // one automatic ask; the command stays available forever.
    void context.globalState.update(FIRST_RUN_KEY, true);
    if (deps.managedOffer !== undefined) {
      firstRunOfferThisSession.add(context);
      void context.globalState.update(SETUP_OFFER_SHOWN_KEY, true);
    }
    void runFirstRunFlow(context, output, deps).catch((err) =>
      output.appendLine(`[carve] tier flow failed: ${String(err)}`),
    );
  }
}

// rust-analyzer's argument snippets, and why this extension has an opinion
// about another extension's setting.
//
// rust-analyzer defaults `completion.callable.snippets` to `fill_arguments`, so
// the suggest widget's selected item carries a RENDERED ARGUMENT LIST
// (`rehome_by_lod(by_lod)`) where every other supported server carries a bare
// name. VS Code requires an inline item to start with that text verbatim and at
// the same position, so nothing generated can augment it: the ghost stops
// re-rendering as the user arrows the member list, which is the whole gesture.
// `add_parentheses` is no better - `rehome_by_lod()` is equally not a bare name.
//
// The feature still WORKS under it (arrow blind, Escape, Tab, correct member
// with real arguments); what is lost is the live preview while arrowing. So this
// is a nudge, not a requirement, and it is Rust-only: tsserver returns bare
// names, Pylance's completeFunctionParens defaults false, Roslyn has no such
// setting.
const RA_SNIPPET_SECTION = "rust-analyzer.completion.callable";
const RA_SNIPPET_KEY = "snippets";
const RA_NUDGE_KEY = "column80.raSnippetNudgeAnswered";

// The values that render arguments. An ABSENT key counts as one of them:
// rust-analyzer's own default is `fill_arguments`, so unset means the user is in
// the degraded gesture. The usual worry about an absent key - that the server
// might not be installed at all - is answered by the caller's precondition
// rather than by this read. The nudge fires only after a Rust member site has
// been seen with the widget OPEN, and rust-analyzer is what populated that
// widget. A live member list proves the server is running, which no
// configuration read can.
const RENDERS_ARGUMENTS = new Set(["fill_arguments", "add_parentheses"]);

// An answer is remembered PER WORKSPACE, and the reason is a dogfood session
// that lost the gesture in every project but one.
//
// The gate reads the EFFECTIVE value of another extension's setting, which
// includes workspace scope. Reading "already off" in a project whose local
// settings.json sets it, then recording that as an install-wide answer, is
// inferring a fact about the machine from evidence about one folder. Everywhere
// else rust-analyzer falls back to its own default, the gesture is broken, and
// the gate short-circuits before it can ever notice.
//
// The answer goes in `workspaceState`; the SETTING is still written to
// `ConfigurationTarget.Global`. Those pull in opposite directions on purpose.
// The preference is install-wide and a workspace write would drop a
// `.vscode/settings.json` into a repo that may well track it. The evidence the
// question was asked is not install-wide, because the value it was asked about
// is not. Write global, never assume the value you READ is.
//
// Optional-chained because one older test harness supplies a context with no
// `workspaceState`. Real VS Code always has one; a context without it degrades
// to "nobody has answered yet", which re-asks rather than silently deciding.
function answeredIn(context: vscode.ExtensionContext, key: string): boolean {
  return context.workspaceState?.get<boolean>(key) === true;
}

async function recordAnswer(context: vscode.ExtensionContext, key: string): Promise<void> {
  await context.workspaceState?.update(key, true);
}

// Offers with a reply still outstanding. The message is modeless and the user
// keeps typing under it, so without this a second member site opens a second
// offer for a question already on screen.
//
// In memory, not persisted, and that is the whole point: the persisted flag
// used to be written BEFORE the await to get this effect, which made a toast
// that faded while the user kept typing count as an answer. An unanswered
// question is unanswered.
const offersInFlight = new Set<string>();

// Offers whose toast faded unanswered, per ExtensionContext, which is one VS Code
// session. A faded toast is still not an answer, so nothing persists: the next
// window asks again. Within this one it does not, because re-asking at every
// member site is a nag the user already waved off.
const fadedThisSession = new WeakMap<vscode.ExtensionContext, Set<string>>();

function fadedIn(context: vscode.ExtensionContext, key: string): boolean {
  return fadedThisSession.get(context)?.has(key) === true;
}

function recordFaded(context: vscode.ExtensionContext, key: string): void {
  const faded = fadedThisSession.get(context) ?? new Set<string>();
  faded.add(key);
  fadedThisSession.set(context, faded);
}

/** One-time, one-click, Rust-only offer to turn rust-analyzer's argument
 *  snippets off so the ghost re-renders while the user arrows the member list.
 *
 *  Called per member site, so the ANSWERED path must cost NOTHING: the
 *  workspaceState answered key is read before any `getConfiguration` handle is
 *  taken, and the language test comes before both.
 *
 *  The already-off path does pay a `getConfiguration().get()` per member site,
 *  and that is deliberate. It used to settle the gate instead, which is how one
 *  project's local settings.json silenced the nudge in every other project. The
 *  read is a cache lookup; if it is ever shown to cost, memoise it per workspace
 *  folder and invalidate on `onDidChangeConfiguration`. Never by recording an
 *  answer nobody gave.
 *
 *  Never writes another extension's configuration without a ratifying click,
 *  which is the same invariant `offerModelPull` holds for downloads. A dismissed
 *  message is not a yes. */
export async function offerRaSnippetFix(
  context: vscode.ExtensionContext,
  languageId: string,
  output: vscode.OutputChannel,
): Promise<boolean> {
  if (languageId !== "rust") {
    return false;
  }
  const answered = RA_NUDGE_KEY;
  if (answeredIn(context, answered) || offersInFlight.has(answered) || fadedIn(context, answered)) {
    return false;
  }
  const config = vscode.workspace.getConfiguration(RA_SNIPPET_SECTION);
  const live = config.get<string>(RA_SNIPPET_KEY);
  if (live !== undefined && !RENDERS_ARGUMENTS.has(live)) {
    // Already off. Nothing to ask, and nothing to record: the user did not
    // answer a question, the setting simply happens to be right here.
    return false;
  }
  offersInFlight.add(answered);
  output.appendLine(`[carve] ra snippet nudge offered live=${String(live)}`);
  const TURN_OFF = "Turn it off";
  try {
    const choice = await vscode.window.showInformationMessage(
      "Column 80: rust-analyzer's argument snippets stop Column 80's suggestion from updating as you move" +
        " through the completion list. Turn them off? You trade the parameter placeholders for a" +
        " live preview of the call.",
      TURN_OFF,
      "Not now",
    );
    // A modeless message that faded while the developer kept typing is not an
    // answer, and recording it as one costs them the offer forever. It waits
    // for the next session instead.
    if (choice === undefined) {
      recordFaded(context, answered);
      return false;
    }
    if (choice !== TURN_OFF) {
      output.appendLine(
        "[carve] ra snippet nudge declined; the ghost will not re-render while the widget is open," +
          " and arrow-Escape-Tab still lands the right member",
      );
      await recordAnswer(context, answered);
      return false;
    }
    // Ratify before acting, so a write line with no ratify line above it is a bug
    // by definition. Global scope: this is an install-wide preference of the
    // user's, and writing it per-workspace would drop a `.vscode/settings.json`
    // into every Rust repo they open.
    output.appendLine(`[carve] ra snippet nudge ratified ${RA_SNIPPET_SECTION}.${RA_SNIPPET_KEY}=none`);
    await config.update(RA_SNIPPET_KEY, "none", vscode.ConfigurationTarget.Global);
    await recordAnswer(context, answered);
    return true;
  } finally {
    offersInFlight.delete(answered);
  }
}

// rust-analyzer's hover truncates, and the `/* … */` in the injected block is
// its ellipsis, not the product's. `renderDerivedDef` emits the hover signature
// unchanged apart from the `/* private */` marker on a private tuple field, so
// the block carries whatever the user's rust-analyzer is
// configured to give: five fields, and five enum variants, both by default.
//
// Two keys, because one is half a fix. The dogfood capture that started this
// showed `Metablock` cut at 5 of 13 AND `DatablockKind` cut as an enum.
//
// Measured against rust-analyzer 1.96.0 on a 12-field struct: 5 of 12 at the
// default, 12 of 12 at 64. Driven e2e at the capture site, `Metablock` goes 5
// of 13 to 13 of 13 and `ReadFilters` 5 of 15 to 15 of 15. Full fields move
// hidden-field recall 28.6% -> 48.0% and all-field recall 41.4% -> 50.5%, ahead
// on every one of eight seeds.
//
// The product cannot pass these itself: it reads hovers through
// `vscode.executeHoverProvider`, so the user's own configuration is the only
// lever. Hence a nudge, under the same invariant as the snippet one.
const RA_HOVER_SECTION = "rust-analyzer.hover.show";
const RA_HOVER_KEYS = ["fields", "enumVariants"] as const;
const RA_HOVER_NUDGE_KEY = "column80.raHoverCapNudgeAnswered";

// What the nudge raises the caps to. 64 is the value the spike measured, and it
// is a cap rather than `null` on purpose: unlimited would let a pathological
// type spend the whole block budget on one hover.
const RA_HOVER_TARGET = 64;

// `null` is rust-analyzer's spelling of unlimited. An ABSENT key is its default
// of 5, which truncates - the same reasoning the snippet nudge applies to an
// unset `snippets`.
function hoverCapTruncates(value: number | null | undefined): boolean {
  if (value === null) {
    return false;
  }
  return value === undefined || value < RA_HOVER_TARGET;
}

/** One-time, one-click, Rust-only offer to raise rust-analyzer's hover caps so
 *  the injected block carries a type's whole surface instead of five of its
 *  members and an ellipsis.
 *
 *  Same shape, same gate and the same invariant as `offerRaSnippetFix`, and a
 *  SEPARATE answered key: declining one says nothing about the other. Fired
 *  from the same place, a Rust member site with the widget open, because a live
 *  member list is the only proof rust-analyzer is actually running. */
export async function offerRaHoverCapFix(
  context: vscode.ExtensionContext,
  languageId: string,
  output: vscode.OutputChannel,
): Promise<boolean> {
  if (languageId !== "rust") {
    return false;
  }
  const answered = RA_HOVER_NUDGE_KEY;
  // The snippet offer still on screen counts too: it returns false while its toast is open,
  // and one member site must not put two rust-analyzer questions up at once.
  if (
    answeredIn(context, answered) ||
    offersInFlight.has(answered) ||
    offersInFlight.has(RA_NUDGE_KEY) ||
    fadedIn(context, answered)
  ) {
    return false;
  }
  const config = vscode.workspace.getConfiguration(RA_HOVER_SECTION);
  // The keys that actually truncate, carried through to the write. The offer
  // decision is per key and so is the write: a user who has already set
  // `fields: null` for unlimited, or raised it to 100, must not have that
  // replaced by 64 under a message promising to show them everything.
  const truncating = RA_HOVER_KEYS.filter((key) => hoverCapTruncates(config.get<number | null>(key)));
  if (truncating.length === 0) {
    // Both caps already carry a whole type. Nothing to ask, and nothing to
    // record - the user answered no question.
    return false;
  }
  offersInFlight.add(answered);
  output.appendLine(
    `[carve] ra hover cap nudge offered truncating=${JSON.stringify(truncating)}`,
  );
  const RAISE = "Raise limit";
  try {
    const choice = await vscode.window.showInformationMessage(
      "Column 80: rust-analyzer's hover cuts long structs and enums short, so the model guesses" +
        ` the names it cannot see. Raise rust-analyzer's hover limit to ${RA_HOVER_TARGET}?`,
      RAISE,
      "Not now",
    );
    // Faded unanswered: the same per-session silence as the snippet offer.
    if (choice === undefined) {
      recordFaded(context, answered);
      return false;
    }
    if (choice !== RAISE) {
      output.appendLine(
        "[carve] ra hover cap nudge declined; the injected block will keep showing five members" +
          " per type and an ellipsis for the rest",
      );
      await recordAnswer(context, answered);
      return false;
    }
    // One click, every key that needed raising. Two toasts for one decision is
    // the product making the developer manage it; writing a key that did not
    // need it is the product overruling them.
    for (const key of truncating) {
      output.appendLine(
        `[carve] ra hover cap nudge ratified ${RA_HOVER_SECTION}.${key}=${RA_HOVER_TARGET}`,
      );
      await config.update(key, RA_HOVER_TARGET, vscode.ConfigurationTarget.Global);
    }
    await recordAnswer(context, answered);
    return true;
  } finally {
    offersInFlight.delete(answered);
  }
}
