import * as os from "os";
import * as vscode from "vscode";
import { ProbeCommandFn } from "../core/hardware";
import { hasModel, listModels } from "../core/ollama";
import { CATALOGUE, CatalogueRow, downloadBytesFor, driverFloor } from "../core/catalogue";
import {
  Machine,
  ProbeMachineOptions,
  compareVersions,
  defaultStoreDir,
  platformKey,
  probeMachine,
  shortGpuName,
} from "../core/machine";
import { MANAGED_INSTALLER_BUILT, Option, Recommendation, firstFailingGate, recommend } from "../core/recommend";
import { renderGuide } from "../core/setupGuide";
import { isLocalOpenAiBase } from "../core/config";
import { escapeBreaks } from "../core/errorBound";
import { LOCAL_OPENAI_LOOPBACK_RULE, readConfig } from "./config";
import { runTransition } from "./setupTransition";
import {
  FIRST_RUN_KEY,
  FirstRunDeps,
  ManagedOfferItem,
  SETUP_OFFER_SHOWN_KEY,
  TierFlowOutcome,
  firstRunOfferedThisSession, offerModelPull, runFirstRunFlow, startOllamaTerminal } from "./firstRun";

// "Column 80: Set Up Models": the decision surface over the catalogue, and the
// one automatic offer that opens it. Every decision is core-side (probeMachine,
// recommend, renderGuide); this file turns a Recommendation into a QuickPick
// and a pick into a settings write, a guide tab or a ratified Ollama pull.
//
// Two promises the surface keeps (session-v97 goal Invariants 2, 3, 8; m1-surface
// §5, §6, B1-B7):
//   - Nothing downloads and nothing new is spawned before a click. Opening the
//     command, browsing it, opening a guide and the automatic offer itself run
//     only the hardware probe. A download goes through `offerModelPull`, which
//     asks for its own Download click.
//   - Every decision writes one `[setup]` line on the channel.

/** Test seams: every side effect that is not a vscode UI gesture. */
export interface SetupModelsDeps {
  /** Injected so no real nvidia-smi runs. */
  probe?: ProbeMachineOptions;
  /** Default CATALOGUE. */
  rows?: readonly CatalogueRow[];
  /** The Ollama catalogue read: is the row's tag already downloaded? */
  listModels?: typeof listModels;
  /** Reaches the download only through `offerModelPull`. */
  pull?: FirstRunDeps["pull"];
  ollamaCheck?: ProbeCommandFn;
  fnGenModelChanged?: () => void;
  /** "Use Ollama (the tier picker)". Default `runFirstRunFlow`. */
  runTierFlow?: () => Promise<TierFlowOutcome | void>;
}


/** Guides rendered by the command name this port (B7f). */
const GUIDE_PORT = 8080;
const DEFAULT_LOCAL_BASE = `http://127.0.0.1:${GUIDE_PORT}/v1`;

// The fixed labels the contract names (B6).
const CONNECT = "Connect to a server I started";
const USE_OLLAMA = "Use Ollama (the tier picker)";
const AUTOCOMPLETE_OFF = "Turn autocomplete off";
const AUTOCOMPLETE_ON = "Turn autocomplete on";
const WHY_MISSING = "Why are some models missing?";
const SET_IT_UP_FOR_ME = "Set it up for me";
const SHOW_ME_THE_STEPS = "Show me the steps";
const OFFER_ITEM_LABEL = "$(rocket) Set up the fastest models for this machine";
const DRIVER_SECTION = "Needs a newer NVIDIA driver";

// `QuickPickItemKind.Separator` is -1 in VS Code; the literal covers a host
// (or a stub) that does not export the enum.
const SEPARATOR = (vscode.QuickPickItemKind?.Separator ?? -1) as vscode.QuickPickItemKind;

/** Contexts with an automatic offer already under way in this session: the
 *  first-run offer and the upgrade offer must never both ask in one activation,
 *  whichever registers first. */
const offeredThisSession = new WeakSet<object>();

type Action =
  | { kind: "option"; option: Option }
  | { kind: "driver"; option: Option }
  | { kind: "connect" }
  | { kind: "use-ollama" }
  | { kind: "autocomplete"; next: "on" | "off" }
  | { kind: "why-missing" };

interface Surface {
  machine: Machine;
  recommendation: Recommendation;
}

function column80(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration("column80");
}

/** A blank string reads as unset everywhere config.ts reads a string setting,
 *  and the Settings UI stores "" when a field is cleared. */
function blank(v: unknown): boolean {
  return v === undefined || (typeof v === "string" && v.trim() === "");
}

/** The value a workspace or folder scope pins, or undefined when neither does
 *  (a blank pins nothing). The folder scope is the more specific. */
function narrowerValue(key: string): unknown {
  const info = column80().inspect?.(key);
  const v = info?.workspaceFolderValue !== undefined ? info.workspaceFolderValue : info?.workspaceValue;
  return blank(v) ? undefined : v;
}

/** Write a setting at Global and say so when it took no effect. A workspace or
 *  folder value outranks Global, so the write can land and change nothing; the
 *  same check-and-warn `writeTierSetting` does. A blank narrower value is not an
 *  override (item 4). True when nothing narrower contradicts what was written. */
async function writeGlobal(key: string, value: unknown, output: vscode.OutputChannel): Promise<boolean> {
  await column80().update(key, value, vscode.ConfigurationTarget.Global);
  let effective: unknown;
  if (typeof column80().inspect === "function") {
    effective = narrowerValue(key);
    if (effective === undefined || (!blank(value) && effective === value)) {
      return true;
    }
  } else {
    effective = column80().get(key);
    if (effective === value || (blank(effective) && blank(value))) {
      return true;
    }
  }
  const shown = (v: unknown): string => (v === undefined ? "(unset)" : escapeBreaks(String(v)));
  output.appendLine(
    `[setup] ${key} wrote ${shown(value)} at Global but the effective value is ${shown(effective)} (overridden in another scope)`,
  );
  void vscode.window.showWarningMessage(
    `Column 80: a workspace or folder setting still sets column80.${key}. Change it there.`,
  );
  return false;
}

/** Item 3b: Set Up Models changes user settings. When this workspace pins the
 *  provider or the model, a Global write would either do nothing or change the
 *  half the workspace does not pin, so the transition is refused before any
 *  write. True when it may go ahead. */
function workspaceAllowsTransition(output: vscode.OutputChannel, what: string): boolean {
  for (const key of ["fnGenProvider", "fnGenModel"]) {
    if (narrowerValue(key) !== undefined) {
      output.appendLine(`[setup] ${what} refused: column80.${key} is set for this workspace; no setting changed`);
      void vscode.window.showWarningMessage(
        `Column 80: column80.${key} is set for this workspace; Set Up Models changes your user settings. Remove the workspace setting first.`,
      );
      return false;
    }
  }
  return true;
}

/** Writes in order and reports whether every one took effect. Dependent keys
 *  come first and the provider last (item 6a): a config listener sees the new
 *  provider only once what it depends on is already there. */
async function writeAll(writes: Array<[string, unknown]>, output: vscode.OutputChannel): Promise<boolean> {
  let all = true;
  for (const [key, value] of writes) {
    all = (await writeGlobal(key, value, output)) && all;
  }
  return all;
}

function isCatalogueTag(model: unknown, rows: readonly CatalogueRow[]): boolean {
  return typeof model === "string" && rows.some((r) => r.ollamaTag !== undefined && r.ollamaTag === model);
}

function providerSetting(): string {
  const raw = column80().get<string>("fnGenProvider", "ollama");
  return typeof raw === "string" ? raw.trim().toLowerCase() : "ollama";
}

/** Local Ollama is the provider: the setting's default, or blank. */
function onOllama(provider: string): boolean {
  return provider === "" || provider === "ollama";
}

/** The catalogue row the configuration runs now (B6): an Ollama row whose tag
 *  is `column80.fnGenModel` while fn-gen is on Ollama. A connected or managed
 *  server (`local-openai`) matches no row in M1, and nor does a cloud provider. */
function currentRowId(rows: readonly CatalogueRow[]): string | undefined {
  if (!onOllama(providerSetting())) {
    return undefined;
  }
  const model = column80().get<string>("fnGenModel", "qwen3-coder:30b");
  return rows.find((r) => r.runtime === "ollama" && r.ollamaTag !== undefined && r.ollamaTag === model)?.id;
}

function fimOn(): boolean {
  return readConfig().fimMode !== "off";
}

/** The production probe reads `vscode.env.remoteName`, so a remote window says
 *  the hardware is the remote host's. An injected probe can still set it. */
async function probe(output: vscode.OutputChannel, deps: SetupModelsDeps): Promise<Machine> {
  const remoteName: string | undefined = vscode.env?.remoteName;
  const injected = deps.probe ?? {};
  return probeMachine({
    ...(remoteName ? { remoteName } : {}),
    ...injected,
    log: (line) => {
      output.appendLine(line);
      injected.log?.(line);
    },
  });
}

async function survey(output: vscode.OutputChannel, deps: SetupModelsDeps): Promise<Surface> {
  const machine = await probe(output, deps);
  const recommendation = recommend(machine, deps.rows ?? CATALOGUE);
  return { machine, recommendation };
}

function storeDir(machine: Machine): string {
  return defaultStoreDir(machine.platform, process.env, os.homedir());
}

function gbText(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

/** The version a row excluded ONLY by its driver needs, or undefined when the
 *  row fails on anything else too (B1). The driver is the one gate a user can
 *  fix from a guide; compute capability, VRAM and RAM are the hardware. */
function driverOnlyNeed(row: CatalogueRow, machine: Machine): string | undefined {
  const gpu = machine.gpu;
  if (gpu === undefined || firstFailingGate(row, machine) === undefined) {
    return undefined;
  }
  const updated: Machine = { ...machine, gpu: { ...gpu, driverVersion: "99999" } };
  if (firstFailingGate(row, updated) !== undefined) {
    return undefined;
  }
  const key = platformKey(machine);
  let need: string | undefined;
  const floor = driverFloor(row, key);
  if (floor !== undefined && compareVersions(gpu.driverVersion, floor) < 0) {
    need = floor;
  }
  for (const b of row.gates.blockedDrivers ?? []) {
    if (b.platforms && !b.platforms.includes(key)) {
      continue;
    }
    const inRange = compareVersions(gpu.driverVersion, b.from) >= 0 && compareVersions(gpu.driverVersion, b.below) < 0;
    if (inRange && (need === undefined || compareVersions(b.below, need) > 0)) {
      need = b.below;
    }
  }
  return need;
}

function optionDetail(option: Option, machine: Machine): string {
  const bytes = downloadBytesFor(option.row, platformKey(machine));
  const parts = [option.row.what];
  if (bytes > 0) {
    parts.push(`${gbText(bytes)} download`);
  }
  parts.push(option.row.why);
  return parts.join(" · ");
}

/** The QuickPick items and the action behind each label. Labels are unique, so
 *  a pick is resolved by its label: a host that hands back a copy of the item
 *  still lands on the right action. */
function buildItems(surface: Surface, rows: readonly CatalogueRow[]): { items: vscode.QuickPickItem[]; actions: Map<string, Action> } {
  const { machine, recommendation } = surface;
  const items: vscode.QuickPickItem[] = [];
  const actions = new Map<string, Action>();
  const add = (item: vscode.QuickPickItem, action: Action): void => {
    if (actions.has(item.label)) {
      return;
    }
    items.push(item);
    actions.set(item.label, action);
  };

  items.push({ label: recommendation.summary, kind: SEPARATOR });
  if (recommendation.remote) {
    items.push({ label: recommendation.remote, kind: SEPARATOR });
  }

  const current = currentRowId(rows);
  const fim = fimOn();
  recommendation.options.forEach((option, i) => {
    // A row with a j2 pair is current only on the half that matches autocomplete.
    const paired = recommendation.options.filter((o) => o.row.id === option.row.id).length > 1;
    const isCurrent = option.row.id === current && (!paired || option.autocomplete === fim);
    const label = isCurrent ? `${option.label} (current)` : option.label;
    add(
      {
        label,
        ...(i === 0 ? { description: "recommended" } : {}),
        detail: optionDetail(option, machine),
      },
      { kind: "option", option },
    );
  });

  // Rows a driver update alone would admit, in recommend() order (A1), one
  // option per row.
  const driverItems: Array<{ item: vscode.QuickPickItem; option: Option }> = [];
  const gpu = machine.gpu;
  if (gpu !== undefined) {
    const needs = new Map<string, string>();
    const fixable: CatalogueRow[] = [];
    for (const excl of recommendation.excluded) {
      const row = rows.find((r) => r.id === excl.rowId);
      const need = row ? driverOnlyNeed(row, machine) : undefined;
      if (row !== undefined && need !== undefined) {
        needs.set(row.id, need);
        fixable.push(row);
      }
    }
    const updated: Machine = { ...machine, gpu: { ...gpu, driverVersion: "99999" } };
    const seen = new Set<string>();
    for (const option of fixable.length > 0 ? recommend(updated, fixable).options : []) {
      if (seen.has(option.row.id)) {
        continue;
      }
      seen.add(option.row.id);
      driverItems.push({
        item: {
          label: `${option.row.name} — update the driver to ${needs.get(option.row.id)}+ (this machine has ${gpu.driverVersion})`,
          detail: "Opens the steps, starting with the driver update.",
        },
        option,
      });
    }
  }
  if (driverItems.length > 0) {
    items.push({ label: DRIVER_SECTION, kind: SEPARATOR });
    for (const d of driverItems) {
      add(d.item, { kind: "driver", option: d.option });
    }
  }

  items.push({ label: "More", kind: SEPARATOR });
  add(
    { label: CONNECT, detail: "Point function generation at a llama-server or Basalt you run on this machine." },
    { kind: "connect" },
  );
  add({ label: USE_OLLAMA, detail: "The hardware tier picker and its Ollama models." }, { kind: "use-ollama" });
  if (fim) {
    add(
      { label: AUTOCOMPLETE_OFF, detail: "Function generation only: no tab completion model, more of the GPU for generation." },
      { kind: "autocomplete", next: "off" },
    );
  } else {
    add({ label: AUTOCOMPLETE_ON, detail: "Tab completion back on." }, { kind: "autocomplete", next: "on" });
  }
  if (recommendation.excluded.length > 0) {
    add({ label: WHY_MISSING, detail: "What each missing model needs that this machine lacks." }, { kind: "why-missing" });
  }
  return { items, actions };
}

async function openMarkdown(content: string): Promise<void> {
  const document = await vscode.workspace.openTextDocument({ language: "markdown", content });
  await vscode.window.showTextDocument(document, { preview: false });
}

async function openGuide(option: Option, machine: Machine, output: vscode.OutputChannel, why: string): Promise<void> {
  output.appendLine(
    `[setup] guide opened row=${option.row.id} autocomplete=${option.autocomplete ? "on" : "off"} (${why})`,
  );
  await openMarkdown(renderGuide({ option, machine, storeDir: storeDir(machine), port: GUIDE_PORT }));
}

function whyMissing(recommendation: Recommendation): string {
  return [
    "# Why are some models missing?",
    "",
    `This machine: ${recommendation.summary}.`,
    "",
    "Column 80 offers only the models this machine can run. These were left out:",
    "",
    ...recommendation.excluded.map((e) => `- ${e.reason}`),
    "",
    'A driver update is the one you can fix yourself: the "Needs a newer NVIDIA driver" entries in **Column 80: Set Up Models** open the steps.',
    "",
  ].join("\n");
}

function pullDeps(deps: SetupModelsDeps): FirstRunDeps {
  return {
    ...(deps.pull ? { pull: deps.pull } : {}),
    ...(deps.ollamaCheck ? { ollamaCheck: deps.ollamaCheck } : {}),
  };
}

/** "Set it up for me" on an Ollama row (B7d): the ratified pull of the row's tag
 *  when it is not on disk, then fn-gen on Ollama with that model. A declined or
 *  failed pull writes nothing. Autocomplete's model, when the option runs it and
 *  it is missing, is offered after, as its own Download click. */
async function setUpOllama(option: Option, output: vscode.OutputChannel, deps: SetupModelsDeps): Promise<void> {
  const row = option.row;
  const tag = row.ollamaTag;
  if (tag === undefined) {
    output.appendLine(`[setup] set up refused row=${row.id}: the row names no Ollama tag`);
    return;
  }
  if (!workspaceAllowsTransition(output, `set up row=${row.id}`)) {
    return;
  }
  const apiBase = readConfig().apiBase;
  output.appendLine(`[setup] set up row=${row.id} runtime=ollama tag=${tag}`);
  const models = await (deps.listModels ?? listModels)(apiBase);
  if (models === undefined) {
    const wayBack = `Once the server is up, run "Column 80: Set Up Models" again.`;
    output.appendLine(`[setup] not applied row=${row.id}: the Ollama server is not answering. ${wayBack}`);
    const choice = await vscode.window.showWarningMessage(
      `Column 80: the Ollama server is not answering, so ${tag} cannot be checked or downloaded. ${wayBack}`,
      "Start ollama serve",
    );
    if (choice === "Start ollama serve") {
      await startOllamaTerminal(output, deps.ollamaCheck);
    }
    return;
  }
  if (!hasModel(models, tag)) {
    const landed = await offerModelPull(apiBase, tag, output, `function generation on ${row.name} needs ${tag}`, pullDeps(deps));
    if (!landed) {
      output.appendLine(`[setup] not applied row=${row.id}: ${tag} was not downloaded, so no setting changed`);
      return;
    }
  }
  // The model, autocomplete as the option says (J2), the tier back on auto so a
  // stale override cannot disable it, then the provider last.
  const fimMode = option.autocomplete ? "on" : "off";
  const writes: Array<[string, unknown]> = [
    ["fnGenModel", tag],
    ["fimMode", fimMode],
  ];
  if (column80().get<string>("hardwareTier", "auto") !== "auto") {
    writes.push(["hardwareTier", "auto"]);
  }
  writes.push(["fnGenProvider", "ollama"]);
  if (await runTransition(() => writeAll(writes, output))) {
    output.appendLine(`[setup] applied row=${row.id} fnGenProvider=ollama fnGenModel=${tag} fimMode=${fimMode}`);
  }
  deps.fnGenModelChanged?.();

  const fim = readConfig();
  if (option.autocomplete && fim.fimMode !== "off" && !hasModel(models, fim.model)) {
    await offerModelPull(apiBase, fim.model, output, "tab completion needs its model", pullDeps(deps));
  }
}

/** Picking an option (B5): an Ollama row asks Set it up for me / Show me the
 *  steps; a managed row goes straight to its guide until the M2 installer
 *  exists. */
async function pickedOption(
  option: Option,
  machine: Machine,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): Promise<void> {
  output.appendLine(`[setup] picked row=${option.row.id} autocomplete=${option.autocomplete ? "on" : "off"}`);
  const managed = option.row.runtime !== "ollama";
  const automatic = option.setUp === "automatic" && (!managed || MANAGED_INSTALLER_BUILT);
  if (!automatic) {
    const why = managed && !MANAGED_INSTALLER_BUILT ? "the managed installer is not built yet" : "this setup needs steps";
    await openGuide(option, machine, output, why);
    return;
  }
  const how = await vscode.window.showQuickPick(
    [
      { label: SET_IT_UP_FOR_ME, detail: managed ? "Download, start and connect it." : `Download ${option.row.ollamaTag ?? "the model"} through Ollama and use it.` },
      { label: SHOW_ME_THE_STEPS, detail: "A guide for this machine in a new tab." },
    ],
    { title: `Column 80: ${option.label}`, placeHolder: "Set it up, or show the steps?" },
  );
  if (how === undefined) {
    output.appendLine(`[setup] dismissed set-up choice row=${option.row.id}`);
    return;
  }
  if (how.label === SHOW_ME_THE_STEPS) {
    await openGuide(option, machine, output, "asked for the steps");
    return;
  }
  if (managed) {
    // Unreachable while MANAGED_INSTALLER_BUILT is false; M2 replaces this arm.
    await openGuide(option, machine, output, "the managed installer is not built yet");
    return;
  }
  await setUpOllama(option, output, deps);
}

async function connect(output: vscode.OutputChannel, deps: SetupModelsDeps): Promise<void> {
  if (!workspaceAllowsTransition(output, "connect")) {
    return;
  }
  const raw = await vscode.window.showInputBox({
    title: "Column 80: connect to a server you started",
    prompt: "The OpenAI-compatible base URL of your llama-server or Basalt on this machine.",
    value: DEFAULT_LOCAL_BASE,
    ignoreFocusOut: true,
  });
  if (raw === undefined) {
    output.appendLine("[setup] connect cancelled; no setting changed");
    return;
  }
  const base = raw.trim();
  if (!isLocalOpenAiBase(base)) {
    output.appendLine(`[setup] connect refused base=${escapeBreaks(base)}: not a loopback URL; no setting changed`);
    void vscode.window.showWarningMessage(`Column 80: not connected. ${LOCAL_OPENAI_LOOPBACK_RULE}`);
    return;
  }
  // A model id left from Ollama or a cloud provider would defeat local-openai's
  // single-model adoption, so it goes unless the user was already on
  // local-openai (where it names one of this server's models).
  const cameFrom = providerSetting();
  const writes: Array<[string, unknown]> = [["localApiBase", base]];
  if (cameFrom !== "local-openai") {
    writes.push(["fnGenModel", undefined]);
  }
  writes.push(["fnGenProvider", "local-openai"]);
  if (await runTransition(() => writeAll(writes, output))) {
    output.appendLine(
      `[setup] connect fnGenProvider=local-openai localApiBase=${base}` +
        (cameFrom !== "local-openai" ? " fnGenModel=cleared" : ""),
    );
  }
  deps.fnGenModelChanged?.();
}

async function setAutocomplete(next: "on" | "off", output: vscode.OutputChannel): Promise<void> {
  if (await writeGlobal("fimMode", next, output)) {
    output.appendLine(`[setup] autocomplete ${next}`);
  }
}

/** "Use Ollama (the tier picker)" means fn-gen on Ollama (J3): from
 *  local-openai or a cloud provider the provider switches back, and a model id
 *  that belonged to that provider, or a catalogue tag Set Up Models wrote, is
 *  cleared so the tier picks the model. A tag the user typed while on Ollama
 *  stays. hardwareTier, fimMode, localApiBase and the key are left alone.
 *
 *  The tier flow must see Ollama as the provider when it computes the tier, so
 *  the switch is written first, and the whole thing is one transition: Escape
 *  at the tier picker restores the two Global values exactly as they were, and
 *  fn-gen rebuilds once, after, on whatever stands (item 2). */
async function useOllama(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): Promise<void> {
  if (!workspaceAllowsTransition(output, "use ollama")) {
    return;
  }
  const rows = deps.rows ?? CATALOGUE;
  const provider = providerSetting();
  const model = column80().get<string>("fnGenModel");
  const before = {
    fnGenModel: column80().inspect?.("fnGenModel")?.globalValue,
    fnGenProvider: column80().inspect?.("fnGenProvider")?.globalValue,
  };
  const writes: Array<[string, unknown]> = [];
  if (!onOllama(provider) || isCatalogueTag(model, rows)) {
    writes.push(["fnGenModel", undefined]);
  }
  if (provider !== "ollama") {
    writes.push(["fnGenProvider", "ollama"]);
  }
  await runTransition(async () => {
    const ok = await writeAll(writes, output);
    output.appendLine(
      `[setup] use ollama: the tier picker` +
        (writes.length === 0
          ? ""
          : ` (${writes.map(([k, v]) => `${k}=${v === undefined ? "cleared" : String(v)}`).join(" ")}${ok ? "" : ", not all applied"})`),
    );
    const outcome = await tierFlow(context, output, deps)();
    if (outcome === "dismissed" && writes.length > 0) {
      // Model first, provider last, as on the way in.
      for (const [key] of writes) {
        await column80().update(key, before[key as keyof typeof before], vscode.ConfigurationTarget.Global);
      }
      output.appendLine("[setup] use ollama dismissed at the tier picker; fnGenModel and fnGenProvider restored");
    }
  });
}

/** The tier flow with this surface's seams, the probe included, so nothing a
 *  test injects is bypassed (review-m1b-l2 #5). Never the first-run item. */
function tierFlow(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): () => Promise<TierFlowOutcome | void> {
  const p = deps.probe;
  const probeDeps =
    p === undefined
      ? {}
      : {
          probe: {
            ...(p.runCommand ? { runCommand: p.runCommand } : {}),
            ...(p.totalMemBytes ? { totalMemBytes: p.totalMemBytes } : {}),
            ...(p.platformInfo ? { platformInfo: p.platformInfo } : {}),
            ...(p.timeoutMs !== undefined ? { timeoutMs: p.timeoutMs } : {}),
          },
        };
  return (
    deps.runTierFlow ??
    (() =>
      runFirstRunFlow(context, output, {
        ...pullDeps(deps),
        ...probeDeps,
        ...(deps.listModels ? { listModels: deps.listModels } : {}),
        ...(deps.fnGenModelChanged ? { fnGenModelChanged: deps.fnGenModelChanged } : {}),
      }))
  );
}

/** The QuickPick and whatever its pick leads to. "Use Ollama" runs the tier
 *  flow (without the first-run item) from here, wherever the surface opened. */
async function showSurface(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
  surface: Surface,
): Promise<void> {
  const rows = deps.rows ?? CATALOGUE;
  const { recommendation, machine } = surface;
  const { items, actions } = buildItems(surface, rows);
  const leading = recommendation.options[0];
  output.appendLine(
    `[setup] options shown leading=${leading ? leading.row.id : "none"} options=${recommendation.options.length}` +
      ` excluded=${recommendation.excluded.length} current=${currentRowId(rows) ?? "none"}` +
      (recommendation.j2 ? " j2=autocomplete-priced" : ""),
  );
  const picked = await vscode.window.showQuickPick(items, {
    title: "Column 80: Set Up Models",
    placeHolder: "Pick how this machine runs Column 80's models. The first option is the recommendation.",
    matchOnDetail: true,
  });
  if (picked === undefined) {
    output.appendLine("[setup] dismissed; no setting changed");
    return;
  }
  const action = actions.get(picked.label);
  if (action === undefined) {
    output.appendLine("[setup] dismissed; no setting changed");
    return;
  }
  switch (action.kind) {
    case "option":
      await pickedOption(action.option, machine, output, deps);
      return;
    case "driver":
      output.appendLine(`[setup] picked driver update row=${action.option.row.id}`);
      await openGuide(action.option, machine, output, "the driver needs an update first");
      return;
    case "connect":
      await connect(output, deps);
      return;
    case "use-ollama":
      await useOllama(context, output, deps);
      return;
    case "autocomplete":
      await setAutocomplete(action.next, output);
      return;
    case "why-missing":
      output.appendLine(`[setup] why missing opened excluded=${recommendation.excluded.length}`);
      await openMarkdown(whyMissing(recommendation));
      return;
  }
}

/** The command body: probe, recommend, pick, act. */
export async function runSetupModels(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps = {},
): Promise<void> {
  const surface = await survey(output, deps);
  await showSurface(context, output, deps, surface);
}

/** Registers column80.setUpModels. */
export function registerSetupModels(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps = {},
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("column80.setUpModels", async () => {
      hideNudge(context);
      try {
        await runSetupModels(context, output, deps);
      } catch (err) {
        output.appendLine(`[setup] Set Up Models failed: ${escapeBreaks(String(err))}`);
        void vscode.window.showWarningMessage(
          "Column 80: Set Up Models failed. The full message is in the output channel.",
        );
      }
    }),
  );
}

/** "an RTX 5080", "an Apple M4 Pro", "a GTX 1080": an all-caps first word reads
 *  as letters. */
function withArticle(name: string): string {
  const first = name.split(/\s+/)[0] ?? "";
  const letters = /^[A-Z0-9]{2,}$/.test(first);
  const vowelSound = letters ? /^[AEFHILMNORSX8]/.test(first) : /^[aeiou]/i.test(first);
  return `${vowelSound ? "an" : "a"} ${name}`;
}

function hardwareName(machine: Machine, summary: string): string {
  if (machine.gpu) {
    return withArticle(shortGpuName(machine.gpu.name));
  }
  if (machine.unifiedMemory) {
    return withArticle(machine.appleChip ?? "Apple Silicon Mac");
  }
  return summary;
}

/** The leading option when it is worth an automatic offer, else undefined with
 *  one `[setup] <which> skipped` line saying why: the user already chose a
 *  non-Ollama provider (B7a), nothing in the catalogue fits, or the
 *  configuration already runs the leading option. */
async function worthOffering(
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
  which: string,
): Promise<{ surface: Surface; leading: Option } | undefined> {
  const provider = providerSetting();
  if (!onOllama(provider)) {
    output.appendLine(`[setup] ${which} skipped: column80.fnGenProvider is ${provider}, the user's own choice`);
    return undefined;
  }
  const surface = await survey(output, deps);
  const leading = surface.recommendation.options[0];
  if (leading === undefined) {
    output.appendLine(`[setup] ${which} skipped: no catalogue option fits ${surface.recommendation.summary}`);
    return undefined;
  }
  if (leading.row.id === currentRowId(deps.rows ?? CATALOGUE)) {
    output.appendLine(`[setup] ${which} skipped: the configuration already runs ${leading.row.id}`);
    return undefined;
  }
  return { surface, leading };
}

function offerText(surface: Surface): string {
  return `Column 80 found ${hardwareName(surface.machine, surface.recommendation.summary)}. Set up the fastest models for it?`;
}

/** The first-run seam's production value (`FirstRunDeps.managedOffer`, B8):
 *  the tier flow calls it once, after its probe, for the item that puts Set Up
 *  Models at the top of the first run's tier picker. No item (the picker as
 *  today) for a non-Ollama provider, a machine nothing fits, or a configuration
 *  that already runs the leading option. Supplying the item spends
 *  `column80.setupOfferShown`, so the same install never also gets the
 *  upgraders' nudge. */
export function makeManagedOffer(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps = {},
): () => Promise<ManagedOfferItem | undefined> {
  return async () => {
    offeredThisSession.add(context);
    const found = await worthOffering(output, deps, "first-run offer");
    if (found === undefined) {
      return undefined;
    }
    const { surface, leading } = found;
    void context.globalState.update(SETUP_OFFER_SHOWN_KEY, true);
    output.appendLine(`[setup] first-run offer item shown in the tier picker leading=${leading.row.id}`);
    return {
      label: OFFER_ITEM_LABEL,
      description: leading.label,
      detail: surface.recommendation.summary,
      open: async () => {
        output.appendLine(`[setup] first-run offer picked; opening Set Up Models`);
        await showSurface(context, output, deps, surface);
      },
    };
  };
}

/** Status-bar nudges on screen, per context, so running the command hides one. */
const nudges = new WeakMap<object, vscode.StatusBarItem>();

/** The upgraders' offer (§6 as amended by B8): an install whose first run was
 *  already done gets one status-bar item, once ever under
 *  `column80.setupOfferShown`, when the leading option is not what the
 *  configuration runs. No toast: it opens Set Up Models when clicked and goes
 *  away when that runs. Register it BEFORE `registerFirstRun`, which marks the
 *  first run done; the in-session guard covers either order. */
export function registerSetupNudge(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps = {},
): void {
  if (context.globalState.get<boolean>(FIRST_RUN_KEY) !== true) {
    return;
  }
  if (
    context.globalState.get<boolean>(SETUP_OFFER_SHOWN_KEY) === true ||
    offeredThisSession.has(context) ||
    firstRunOfferedThisSession(context)
  ) {
    return;
  }
  offeredThisSession.add(context);
  void (async () => {
    const found = await worthOffering(output, deps, "upgrade nudge");
    if (found === undefined || typeof vscode.window.createStatusBarItem !== "function") {
      return;
    }
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    item.text = "$(rocket) Set Up Models";
    item.tooltip = offerText(found.surface);
    item.command = "column80.setUpModels";
    item.show();
    context.subscriptions.push(item);
    nudges.set(context, item);
    void context.globalState.update(SETUP_OFFER_SHOWN_KEY, true);
    output.appendLine(`[setup] upgrade nudge shown in the status bar leading=${found.leading.row.id}`);
  })().catch((err) => output.appendLine(`[setup] upgrade nudge failed: ${escapeBreaks(String(err))}`));
}

/** The B6 name for the upgraders' offer, which B8 made the nudge. */
export const registerUpgradeOffer = registerSetupNudge;

function hideNudge(context: vscode.ExtensionContext): void {
  const item = nudges.get(context);
  if (item !== undefined) {
    item.hide();
    nudges.delete(context);
  }
}
