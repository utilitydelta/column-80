import * as os from "os";
import * as vscode from "vscode";
import { DEFAULT_PROBE_TIMEOUT_MS, ProbeCommandFn, ollamaServerVersion, probeCommandRunner } from "../core/hardware";
import { hasModel, listModels } from "../core/ollama";
import { CATALOGUE, CatalogueRow, downloadBytesFor, driverFloor, ollamaFloor } from "../core/catalogue";
import {
  Machine,
  ProbeMachineOptions,
  compareVersions,
  defaultStoreDir,
  platformKey,
  probeMachine,
  shortGpuName,
} from "../core/machine";
import { MANAGED_AUTOMATION, MANAGED_INSTALLER_BUILT, Option, Recommendation, firstFailingGate, optionFor, recommend } from "../core/recommend";
import {
  DiskSpaceError,
  LockHeldError,
  collectGarbage,
  deleteJournal,
  setupLockPath,
  withFileLock,
  writeJournal,
  downloadArtifact,
  editorIdFor,
  freeBytes,
  installFim,
  installRuntime,
  readRegistrations,
  register,
  unregister,
} from "../core/store";
import type { DownloadProgress, RuntimePaths } from "../core/store";
import { verifySetup } from "../core/verify";
import type { VerifyResult } from "../core/verify";
import { runtimeEnv } from "../core/launch";
import { connectExisting, connectOrSpawn } from "../core/supervisor/supervisorClient";
import type { ConnectOptions, SupervisorSession } from "../core/supervisor/supervisorClient";
import type { ReadyEvent } from "../core/supervisor/protocol";
import { FIM_ROW } from "../core/catalogue";
import type { Artifact } from "../core/catalogue";
import type { ManagedRecord } from "../core/managedRoute";
import { confirmText, diskNeed, diskTooSmall, doneText, gb, planManagedSetup } from "../core/managedPlan";
import type { ManagedPlan } from "../core/managedPlan";
import { managedRuntime, readManagedRecord, recoverJournalLocked, writeManagedRecord } from "./managedRuntime";
import type { ManagedState } from "./managedRuntime";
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
  /** Receives `beforeTierWrites`, which it must call after a tier is picked and
   *  before its own writes (F12). */
  runTierFlow?: (opts: { beforeTierWrites?: () => Promise<void> }) => Promise<TierFlowOutcome | void>;
  /** The managed llama-server flow's effects (session-v97 M2c, F3). Each
   *  absent field is the real module. */
  managed?: Partial<ManagedDeps>;
}

/** F3: every effect of "Set it up for me" on a managed option. */
export interface ManagedDeps {
  installRuntime: typeof installRuntime;
  downloadArtifact: typeof downloadArtifact;
  installFim: typeof installFim;
  register: typeof register;
  unregister: typeof unregister;
  collectGarbage: typeof collectGarbage;
  freeBytes: typeof freeBytes;
  /** F10: M2b's `connectOrSpawn`. */
  connectSupervisor: (opts: ConnectOptions) => Promise<SupervisorSession>;
  /** A running supervisor only, never a spawn (`connectExisting`): a journal
   *  rollback's connection (Invariant 3). */
  connectExisting?: (opts: ConnectOptions) => Promise<SupervisorSession>;
  verifySetup: typeof verifySetup;
  readRegistrations: typeof readRegistrations;
  platformKey?: string;
  storeDir?: string;
  editorId?: string;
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
const OFFER_ITEM_LABEL = "$(rocket) Set up the smartest models for this machine";
const DRIVER_SECTION = "Needs a newer NVIDIA driver";
// F7: a managed setup's own items, after the options.
const MANAGED_SECTION = "Model server";
const STOP_SERVER = "Stop the model server";
const START_SERVER = "Start the model server";
const REMOVE_MODELS = "Remove downloaded models";
const REDETECT = "Re-detect hardware";
const DOWNLOAD_AND_SET_UP = "Download and set up";
const KEEP_IT = "Keep it";
const STEP_DOWN = "Step down";
const ALREADY_RUNNING = "A setup is already running.";
const OTHER_WINDOW = "A setup is already running in another Column 80 window.";
const REMOVE_WHILE_SETUP = "A setup is running; try again when it finishes.";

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
  | { kind: "why-missing" }
  | { kind: "stop-server" }
  | { kind: "start-server" }
  | { kind: "remove-models" }
  | { kind: "redetect" };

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
function currentRowId(rows: readonly CatalogueRow[], record?: ManagedRecord): string | undefined {
  if (record !== undefined) {
    return rows.some((r) => r.id === record.rowId) ? record.rowId : undefined;
  }
  if (!onOllama(providerSetting())) {
    return undefined;
  }
  const model = column80().get<string>("fnGenModel", "qwen3-coder:30b");
  return rows.find((r) => r.runtime === "ollama" && r.ollamaTag !== undefined && r.ollamaTag === model)?.id;
}

function fimOn(): boolean {
  return readConfig().fimMode !== "off";
}

/** Where this editor's managed record lives (F13): the injected store and
 *  editor id, else the defaults the flow uses. */
function recordWhere(context: vscode.ExtensionContext, deps: SetupModelsDeps): { storeDir: string; editorId: string } {
  return {
    storeDir: deps.managed?.storeDir ?? defaultStoreDir(process.platform, process.env, os.homedir()),
    editorId: deps.managed?.editorId ?? editorIdFor(context.extensionPath ?? __dirname),
  };
}

/** The managed setup this editor recorded, as the store says it (F13). */
function managedRecord(context: vscode.ExtensionContext, deps: SetupModelsDeps): ManagedRecord | undefined {
  const w = recordWhere(context, deps);
  return readManagedRecord(context, w.storeDir, w.editorId);
}

/** Writes (or clears) the record in the store and globalState; this window's
 *  own write, so no sync reacts to it. */
async function saveManagedRecord(
  context: vscode.ExtensionContext,
  deps: SetupModelsDeps,
  record: ManagedRecord | undefined,
  output: vscode.OutputChannel,
): Promise<void> {
  const w = recordWhere(context, deps);
  await writeManagedRecord(context, w.storeDir, w.editorId, record, (l) => output.appendLine(l));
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
    // An Ollama tag's size is its whole manifest, and Ollama skips every layer
    // already on disk: a sibling tag of the same model can cost a fraction.
    parts.push(option.row.runtime === "ollama" ? `up to ${gbText(bytes)} download` : `${gbText(bytes)} download`);
  }
  parts.push(option.row.why);
  return parts.join(" · ");
}

/** The QuickPick items and the action behind each label. Labels are unique, so
 *  a pick is resolved by its label: a host that hands back a copy of the item
 *  still lands on the right action. */
function buildItems(
  surface: Surface,
  rows: readonly CatalogueRow[],
  record?: ManagedRecord,
  serverState: ManagedState = "none",
): { items: vscode.QuickPickItem[]; actions: Map<string, Action> } {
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

  const current = currentRowId(rows, record);
  const fim = fimOn();
  recommendation.options.forEach((option, i) => {
    // A row with a j2 pair is current only on the half that matches autocomplete
    // (the record's, for a managed setup).
    const paired = recommendation.options.filter((o) => o.row.id === option.row.id).length > 1;
    const wantFim = record !== undefined ? record.autocomplete : fim;
    const isCurrent = option.row.id === current && (!paired || option.autocomplete === wantFim);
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

  // F7: a managed setup's server and downloads, right after the options.
  if (record !== undefined) {
    items.push({ label: MANAGED_SECTION, kind: SEPARATOR });
    const state = serverState;
    add({ label: STOP_SERVER, detail: "Stop the model server; it starts again when Column 80 next starts, or with Start." }, { kind: "stop-server" });
    if (state !== "ready" && state !== "loading") {
      add({ label: START_SERVER, detail: "Start the model server for the current setup." }, { kind: "start-server" });
    }
    add({ label: REMOVE_MODELS, detail: "Delete downloaded models to free disk." }, { kind: "remove-models" });
    add({ label: REDETECT, detail: "Read this machine's hardware again and show the options for it." }, { kind: "redetect" });
  }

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
async function setUpOllama(
  context: vscode.ExtensionContext,
  option: Option,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): Promise<void> {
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
  // The floor gates the whole set-up, tag on disk or not: an Ollama too old to
  // load the tag leaves fn-gen dead whether it was pulled today or last week.
  const floor = ollamaFloor(row, option.autocomplete);
  let floorNote = "";
  if (floor !== undefined) {
    const version = await ollamaServerVersion(deps.ollamaCheck ?? probeCommandRunner(DEFAULT_PROBE_TIMEOUT_MS));
    if (version === undefined) {
      output.appendLine(`[setup] ollama version unknown row=${row.id} floor=${floor}: \`ollama --version\` reached no server, so the download offer states the floor`);
      floorNote = `, which runs only on Ollama ${floor} or newer (check with \`ollama --version\`)`;
    } else if (compareVersions(version, floor) < 0) {
      await refuseOldOllama(row, tag, version, floor, output);
      return;
    } else {
      output.appendLine(`[setup] ollama version=${version} floor=${floor} row=${row.id}`);
    }
  }
  if (!hasModel(models, tag)) {
    const landed = await offerModelPull(apiBase, tag, output, `function generation on ${row.name} needs ${tag}${floorNote}`, pullDeps(deps));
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
  await clearManagedRecord(context, output, deps, `set up row=${row.id}`);
  if (await runTransition(() => writeAll(writes, output))) {
    output.appendLine(`[setup] applied row=${row.id} fnGenProvider=ollama fnGenModel=${tag} fimMode=${fimMode}`);
  }
  deps.fnGenModelChanged?.();

  const fim = readConfig();
  if (option.autocomplete && fim.fimMode !== "off" && !hasModel(models, fim.model)) {
    await offerModelPull(apiBase, fim.model, output, "tab completion needs its model", pullDeps(deps));
  }
}

/** The honest refusal when the running Ollama is older than the tag needs:
 *  nothing is pulled and no setting changes. */
async function refuseOldOllama(row: CatalogueRow, tag: string, version: string, floor: string, output: vscode.OutputChannel): Promise<void> {
  const how = process.platform === "darwin" ? " (from ollama.com/download, or `brew upgrade ollama` if Homebrew installed it)" : " from ollama.com/download";
  output.appendLine(
    `[setup] not applied row=${row.id}: Ollama ${version} is older than ${floor}, the oldest that runs ${tag}; nothing was downloaded and no setting changed`,
  );
  const choice = await vscode.window.showWarningMessage(
    `Column 80: ${row.name} needs Ollama ${floor} or newer, and the running Ollama is ${version}. Update Ollama${how}, restart it, then run "Column 80: Set Up Models" again. Nothing was downloaded.`,
    "Get Ollama",
  );
  if (choice === "Get Ollama") {
    void vscode.env.openExternal(vscode.Uri.parse("https://ollama.com/download"));
  }
}

/** Picking an option (B5): an Ollama row asks Set it up for me / Show me the
 *  steps; a managed row goes straight to its guide until the M2 installer
 *  exists. */
async function pickedOption(
  context: vscode.ExtensionContext,
  option: Option,
  machine: Machine,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): Promise<void> {
  output.appendLine(`[setup] picked row=${option.row.id} autocomplete=${option.autocomplete ? "on" : "off"}`);
  const managed = option.row.runtime !== "ollama";
  // F3: the managed flow runs only with the installer built, on a platform in
  // MANAGED_AUTOMATION, for a llama-server row (Basalt is M3). Everything else
  // keeps M1's behaviour: an Ollama row asks, a managed row opens its guide.
  const key = deps.managed?.platformKey ?? platformKey(machine);
  const managedAutomatic =
    managed && MANAGED_INSTALLER_BUILT && MANAGED_AUTOMATION[key] === true && option.row.runtime === "llama-server";
  const automatic = managed ? option.setUp === "automatic" && managedAutomatic : option.setUp === "automatic";
  if (!automatic) {
    const why = !managed
      ? "this setup needs steps"
      : !MANAGED_INSTALLER_BUILT
        ? "the managed installer is not built yet"
        : option.row.runtime !== "llama-server"
          ? `the managed ${option.row.runtime} installer is not built yet`
          : "this setup needs steps";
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
    await runManagedFlow(context, option, machine, output, deps);
    return;
  }
  await setUpOllama(context, option, output, deps);
}

// ---- the managed flow (session-v97 M2c, F3-F5, F9, F10) ----------------------

/** F4: never two flows at once in this window. */
let managedFlowRunning = false;

type ManagedStage = "confirm" | "register" | "download" | "install" | "ensure" | "verify" | "record";

interface ResolvedManaged extends ManagedDeps {
  connectExisting: (opts: ConnectOptions) => Promise<SupervisorSession>;
  platformKey: string;
  storeDir: string;
  editorId: string;
}

function resolveManaged(context: vscode.ExtensionContext, machine: Machine, deps: SetupModelsDeps): ResolvedManaged {
  const m = deps.managed ?? {};
  const extensionPath = context.extensionPath ?? __dirname;
  return {
    installRuntime: m.installRuntime ?? installRuntime,
    downloadArtifact: m.downloadArtifact ?? downloadArtifact,
    installFim: m.installFim ?? installFim,
    register: m.register ?? register,
    unregister: m.unregister ?? unregister,
    collectGarbage: m.collectGarbage ?? collectGarbage,
    freeBytes: m.freeBytes ?? freeBytes,
    connectSupervisor: m.connectSupervisor ?? connectOrSpawn,
    connectExisting: m.connectExisting ?? connectExisting,
    verifySetup: m.verifySetup ?? verifySetup,
    readRegistrations: m.readRegistrations ?? readRegistrations,
    platformKey: m.platformKey ?? platformKey(machine),
    storeDir: m.storeDir ?? storeDir(machine),
    editorId: m.editorId ?? editorIdFor(extensionPath),
  };
}

/** Thrown inside the flow for a failed step whose reason is not an exception
 *  (a VerifyResult that is not ok). */
class StageFailure extends Error {
  constructor(
    readonly stage: ManagedStage,
    readonly reason: string,
  ) {
    super(reason);
  }
}

function isAbortLike(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (err instanceof Error && err.name === "AbortError");
}

function cancelled(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    const fire = (): void => {
      const e = new Error("cancelled");
      e.name = "AbortError";
      reject(e);
    };
    if (signal.aborted) {
      fire();
    } else {
      signal.addEventListener("abort", fire, { once: true });
    }
  });
}

function mbText(bytes: number): string {
  return String(Math.round(bytes / 1e6));
}

function etaText(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec) || sec < 0) {
    return "";
  }
  return sec < 90 ? `, about ${Math.max(1, Math.round(sec))} s left` : `, about ${Math.round(sec / 60)} min left`;
}

async function openGuideWithReason(
  option: Option,
  machine: Machine,
  output: vscode.OutputChannel,
  stage: ManagedStage,
  reason: string,
): Promise<void> {
  output.appendLine(`[setup] guide opened row=${option.row.id} autocomplete=${option.autocomplete ? "on" : "off"} (set up failed at ${stage})`);
  const head = `> **Set it up for me stopped at the ${stage} step:** ${reason}\n>\n> The steps below do the same by hand.\n\n`;
  await openMarkdown(head + renderGuide({ option, machine, storeDir: storeDir(machine), port: GUIDE_PORT }));
}

/** "Set it up for me" on a managed llama-server option. One flow per window;
 *  a second click says so. The done message is shown after the guard is
 *  released, so its Step down can open Set Up Models again. */
async function runManagedFlow(
  context: vscode.ExtensionContext,
  option: Option,
  machine: Machine,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): Promise<void> {
  if (managedFlowRunning) {
    output.appendLine(`[setup] managed refused row=${option.row.id}: a setup is already running`);
    void vscode.window.showInformationMessage(ALREADY_RUNNING);
    return;
  }
  managedFlowRunning = true;
  let after: (() => Promise<void>) | undefined;
  try {
    after = await managedFlow(context, option, machine, output, deps);
  } finally {
    managedFlowRunning = false;
  }
  await after?.();
}

async function managedFlow(
  context: vscode.ExtensionContext,
  option: Option,
  machine: Machine,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): Promise<(() => Promise<void>) | undefined> {
  const row = option.row;
  const autocomplete = option.autocomplete;
  const tag = `row=${row.id} autocomplete=${autocomplete ? "on" : "off"}`;
  if (!workspaceAllowsTransition(output, `managed set up ${tag}`)) {
    return undefined;
  }
  const md = resolveManaged(context, machine, deps);
  const log = (line: string): void => output.appendLine(line);
  const started = Date.now();

  // (1) What is missing, the disk, the confirm.
  const plan = await planManagedSetup(md.storeDir, row, autocomplete, md.platformKey);
  const free = await md.freeBytes(md.storeDir);
  output.appendLine(
    `[setup] managed confirm ${tag} download=${plan.downloadBytes} bytes (${gb(plan.downloadBytes)} GB, ${plan.missing.length} of ${plan.objects.length} object(s))` +
      ` free=${free === undefined ? "unknown" : `${free} bytes`} store=${md.storeDir}`,
  );
  if (diskTooSmall(free, plan.downloadBytes)) {
    const err = new DiskSpaceError(md.storeDir, free as number, diskNeed(plan.downloadBytes));
    output.appendLine(`[setup] managed refused at confirm ${tag}: ${err.message}`);
    void vscode.window.showWarningMessage(`Column 80: ${err.message}`);
    return undefined;
  }
  const choice = await vscode.window.showInformationMessage(confirmText(row, plan, free), { modal: true }, DOWNLOAD_AND_SET_UP);
  if (choice !== DOWNLOAD_AND_SET_UP) {
    output.appendLine(`[setup] managed cancelled at confirm ${tag}; nothing downloaded or changed`);
    return undefined;
  }

  // (2) F14: one setup at a time per store, from here to the record write or
  // the end of the rollback. A holder in another window refuses this one.
  let acquired = false;
  try {
    return await withFileLock(
      setupLockPath(md.storeDir),
      { label: "setup", what: "setting up a model", waitMs: 0, log },
      async () => {
        acquired = true;
        return await managedFlowLocked(context, option, machine, output, deps, md, plan, tag, started);
      },
    );
  } catch (err) {
    if (!acquired && err instanceof LockHeldError) {
      output.appendLine(`[setup] managed refused ${tag}: a setup is already running in another Column 80 window`);
      void vscode.window.showInformationMessage(OTHER_WINDOW);
      return undefined;
    }
    throw err;
  }
}

/** The flow inside the setup lock: a leftover journal first, then this
 *  setup's journal, register, download, switch, verify, and the record. */
async function managedFlowLocked(
  context: vscode.ExtensionContext,
  option: Option,
  machine: Machine,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
  md: ResolvedManaged,
  confirmedPlan: ManagedPlan,
  tag: string,
  started: number,
): Promise<(() => Promise<void>) | undefined> {
  const row = option.row;
  const autocomplete = option.autocomplete;
  const log = (line: string): void => output.appendLine(line);
  let plan = confirmedPlan;

  // A setup a dead window left is rolled back before this one starts (F14).
  // Its connection never spawns a supervisor, and one it opened is closed.
  let opened: SupervisorSession | undefined;
  const live = managedRuntime.hasLiveSession(context) ? managedRuntime.liveSession() : undefined;
  let recovered: boolean;
  try {
    recovered = await recoverJournalLocked(md.storeDir, {
      register: md.register,
      unregister: md.unregister,
      collectGarbage: md.collectGarbage,
      log,
      recordOf: (editorId) => readManagedRecord(context, md.storeDir, editorId),
      session: async () => live ?? (opened ??= await md.connectExisting(managedRuntime.connectOptions(context))),
    });
  } finally {
    opened?.close();
  }
  if (recovered) {
    // Its garbage collection may have taken objects the confirm counted.
    plan = await planManagedSetup(md.storeDir, row, autocomplete, md.platformKey);
  }

  // Register FIRST (D2): a garbage collection in another window never takes
  // the objects this flow is about to fetch. The row's earlier list, if any, is
  // what a rollback puts back.
  let stage: ManagedStage = "register";
  let prior: string[] | undefined;
  try {
    prior = (await md.readRegistrations(md.storeDir, md.editorId))[row.id];
  } catch {
    prior = undefined;
  }
  // The managed setup this flow replaces, if any: a failed switch puts it back.
  const previous = readManagedRecord(context, md.storeDir, md.editorId);
  const to = { rowId: row.id, autocomplete };
  let journaled = false;
  let ensureSent = false;
  let session: SupervisorSession | undefined;
  let freshSession = false;
  let registered = false;
  const signal = { current: undefined as AbortSignal | undefined };

  const rollback = async (): Promise<void> => {
    let restored = false;
    if (ensureSent && session !== undefined && previous !== undefined) {
      // A switch from a working managed setup: put that setup back, so the user
      // is where they were. Its record was never touched.
      try {
        const back = await session.ensure({ rowId: previous.rowId, autocomplete: previous.autocomplete }, "switch");
        managedRuntime.adopt(context, output, previous, session, back);
        restored = true;
        output.appendLine(`[setup] managed restored ${previous.rowId}`);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        output.appendLine(`[setup] managed restore failed: ${escapeBreaks(why)}`);
        managedRuntime.markStopped(context, output, previous, why);
      }
    } else if (ensureSent && session !== undefined) {
      // F10: a flow that started from no managed setup leaves nothing running.
      try {
        await session.stop();
        output.appendLine(`[setup] managed rollback ${tag}: model server stopped`);
      } catch (err) {
        output.appendLine(`[setup] managed rollback ${tag}: stop failed: ${escapeBreaks(String(err))}`);
      }
    }
    managedRuntime.endOwnSwitch();
    if (session !== undefined && freshSession && !restored) {
      session.close();
    }
    // Only this editor's registration of this row (F14).
    if (registered || stage !== "register") {
      try {
        if (prior !== undefined) {
          await md.register(md.storeDir, md.editorId, row.id, prior, { log });
        } else {
          await md.unregister(md.storeDir, md.editorId, row.id, { log });
        }
      } catch (err) {
        output.appendLine(`[setup] managed rollback ${tag}: unregister failed: ${escapeBreaks(String(err))}`);
      }
    }
    try {
      const gc = await md.collectGarbage(md.storeDir, { log });
      output.appendLine(`[setup] managed rollback ${tag}: removed ${gc.removed.length} item(s), freed ${gc.freedBytes} bytes`);
    } catch (err) {
      output.appendLine(`[setup] managed rollback ${tag}: garbage collection failed: ${escapeBreaks(String(err))}`);
    }
    if (journaled) {
      await deleteJournal(md.storeDir).catch((err) => output.appendLine(`[setup] managed journal not deleted: ${escapeBreaks(String(err))}`));
    }
  };

  let runtime: RuntimePaths | undefined;
  let ready: ReadyEvent | undefined;
  let verdict: VerifyResult | undefined;
  let record: ManagedRecord = { rowId: row.id, autocomplete, at: "" };
  const journal = {
    editorId: md.editorId,
    rowId: row.id,
    prior: prior ?? null,
    ...(previous !== undefined ? { from: { rowId: previous.rowId, autocomplete: previous.autocomplete } } : {}),
    to,
    at: new Date().toISOString(),
    ensureSent: false,
  };
  try {
    // The journal: what a rollback after a crash or a reload needs (F14).
    await writeJournal(md.storeDir, journal);
    journaled = true;
    const t = Date.now();
    await md.register(md.storeDir, md.editorId, row.id, plan.objects, { log });
    registered = true;
    output.appendLine(`[setup] managed register ${tag} objects=${plan.objects.length} editor=${md.editorId} ms=${Date.now() - t}`);

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Column 80: setting up ${row.name}`, cancellable: true },
      async (progress, token) => {
        const controller = new AbortController();
        signal.current = controller.signal;
        token?.onCancellationRequested?.(() => controller.abort());
        // Bytes still to fetch per object (F15: a resumable `.partial` counts
        // only what is left), and where its download's `received` starts
        // counting toward that.
        const missing = new Map(plan.missing.map((a) => [a.sha256, plan.remaining[a.sha256] ?? a.sizeBytes]));
        const total = plan.downloadBytes;
        let done = 0;
        let reportedPct = 0;
        let current: Artifact | undefined;
        const finish = (a: Artifact | undefined): void => {
          if (a !== undefined && missing.has(a.sha256)) {
            done += missing.get(a.sha256) as number;
            missing.delete(a.sha256);
          }
        };
        const onProgress = (p: DownloadProgress): void => {
          if (current === undefined || !missing.has(current.sha256) || total <= 0) {
            return;
          }
          const left = missing.get(current.sha256) as number;
          const already = current.sizeBytes - left;
          const got = Math.max(0, Math.min(p.received, current.sizeBytes) - already);
          const shown = Math.min(total, done + Math.min(got, left));
          const pct = Math.floor((shown / total) * 100);
          const rate = p.bytesPerSec;
          const eta = rate !== undefined && rate > 0 ? (total - shown) / rate : undefined;
          progress.report({ increment: Math.max(0, pct - reportedPct), message: `${mbText(shown)} / ${mbText(total)} MB${etaText(eta)}` });
          reportedPct = Math.max(reportedPct, pct);
        };
        const opts = { signal: controller.signal, onProgress, log };

        stage = "install";
        let t0 = Date.now();
        runtime = await md.installRuntime(md.storeDir, md.platformKey, {
          ...opts,
          onArtifact: (a: Artifact) => {
            finish(current);
            current = a;
          },
        });
        finish(current);
        output.appendLine(
          `[setup] managed install runtime ${tag} exe=${runtime.exe} bytes=${plan.runtime.reduce((n, a) => n + a.sizeBytes, 0)} ms=${Date.now() - t0}`,
        );

        stage = "download";
        for (const a of plan.artifacts) {
          t0 = Date.now();
          current = a;
          const fetched = missing.has(a.sha256);
          await md.downloadArtifact(md.storeDir, a, opts);
          finish(a);
          output.appendLine(
            `[setup] managed download ${a.file} ${tag} bytes=${a.sizeBytes}${fetched ? "" : " (already in the store)"} ms=${Date.now() - t0}`,
          );
        }
        if (autocomplete && plan.fim !== undefined) {
          stage = "install";
          t0 = Date.now();
          current = plan.fim;
          await md.installFim(md.storeDir, opts);
          finish(plan.fim);
          output.appendLine(`[setup] managed install ${FIM_ROW.file} ${tag} bytes=${plan.fim.sizeBytes} ms=${Date.now() - t0}`);
        }
        if (controller.signal.aborted) {
          throw cancelledError();
        }

        // (4) The supervisor: switch to this setup and wait for `ready`.
        stage = "ensure";
        progress.report({ message: "Starting the model server…" });
        t0 = Date.now();
        const got = await managedRuntime.sessionFor(md.connectSupervisor, context);
        session = got.session;
        freshSession = got.fresh;
        // Before the switch: a rollback after a crash from here on must ask the
        // supervisor what runs.
        await writeJournal(md.storeDir, { ...journal, ensureSent: true });
        ensureSent = true;
        managedRuntime.beginOwnSwitch(to);
        output.appendLine(`[setup] managed ensure ${tag} mode=switch`);
        ready = await Promise.race([session.ensure(to, "switch"), cancelled(controller.signal)]);
        output.appendLine(
          `[setup] managed ensure ready ${tag} genPort=${ready.genPort} genPid=${ready.genPid}` +
            `${ready.fimPort !== undefined ? ` fimPort=${ready.fimPort}` : ""} ms=${Date.now() - t0}`,
        );

        // (5) Honest fit (Invariant 5).
        stage = "verify";
        progress.report({ message: "Checking it works…" });
        t0 = Date.now();
        verdict = await md.verifySetup(
          {
            platformKey: md.platformKey,
            genPid: ready.genPid,
            genBase: `http://127.0.0.1:${ready.genPort}`,
            ...(autocomplete && ready.fimPort !== undefined ? { fimBase: `http://127.0.0.1:${ready.fimPort}` } : {}),
            row,
            autocomplete,
            exe: runtime.exe,
            env: runtimeEnv(runtime),
            signal: controller.signal,
            log,
          },
          {},
        );
        output.appendLine(
          `[setup] managed verify ${tag} ok=${verdict.ok} stage=${verdict.stage}` +
            `${verdict.tokS !== undefined ? ` tokS=${verdict.tokS}` : ""}${verdict.fimMs !== undefined ? ` fimMs=${verdict.fimMs}` : ""}` +
            `${verdict.belowMeasured ? " belowMeasured" : ""}${verdict.reason ? ` reason=${escapeBreaks(verdict.reason)}` : ""} ms=${Date.now() - t0}`,
        );
        if (controller.signal.aborted) {
          throw cancelledError();
        }
        if (!verdict.ok) {
          throw new StageFailure("verify", verdict.reason ?? `the ${verdict.stage} check failed`);
        }
      },
    );
    record = { rowId: row.id, autocomplete, at: new Date().toISOString() };

    // (6) The record, in the store file first (F13: the truth), then the
    // globalState copy. A record that cannot be written fails the setup.
    stage = "record";
    await managedRuntime.writing(() => saveManagedRecord(context, deps, record, output));
  } catch (err) {
    const aborted = signal.current !== undefined && isAbortLike(err, signal.current);
    if (aborted) {
      output.appendLine(`[setup] managed cancelled at ${stage} ${tag} ms=${Date.now() - started}`);
      await rollback();
      return undefined;
    }
    const reason = err instanceof StageFailure ? err.reason : err instanceof Error ? err.message : String(err);
    output.appendLine(`[setup] managed failed at ${stage} ${tag}: ${escapeBreaks(reason)} ms=${Date.now() - started}`);
    await rollback();
    await openGuideWithReason(option, machine, output, stage, reason);
    return undefined;
  }

  // Success: the record is written; this window adopts the session, the
  // journal goes and the lock with it; the settings after, the provider last.
  await managedRuntime.writing(async () => {
    if (session !== undefined && ready !== undefined) {
      managedRuntime.adopt(context, output, record, session, ready);
    }
  });
  managedRuntime.endOwnSwitch();
  await deleteJournal(md.storeDir).catch((err) => output.appendLine(`[setup] managed journal not deleted: ${escapeBreaks(String(err))}`));
  const fimMode = autocomplete ? "on" : "off";
  const v = verdict as VerifyResult;
  return async () => {
    const applied = await runTransition(() =>
      writeAll(
        [
          ["fimMode", fimMode],
          ["fnGenProvider", "local-openai"],
        ],
        output,
      ),
    );
    deps.fnGenModelChanged?.();
    output.appendLine(
      `[setup] managed done ${tag} tokS=${v.tokS ?? "unknown"}${v.belowMeasured ? " belowMeasured" : ""}` +
        ` fnGenProvider=local-openai fimMode=${fimMode}${applied ? "" : " (not all settings applied)"} ms=${Date.now() - started}`,
    );
    const text = doneText(row, autocomplete, v.tokS, v.belowMeasured === true);
    if (!v.belowMeasured) {
      void vscode.window.showInformationMessage(text);
      return;
    }
    const pick = await vscode.window.showInformationMessage(text, KEEP_IT, STEP_DOWN);
    if (pick === STEP_DOWN) {
      output.appendLine(`[setup] managed step down from ${tag}`);
      await runSetupModels(context, output, deps, { below: { rowId: row.id, autocomplete } });
    } else {
      output.appendLine(`[setup] managed kept ${tag} below its measured speed`);
    }
  };
}

function cancelledError(): Error {
  const e = new Error("cancelled");
  e.name = "AbortError";
  return e;
}

/** F7: Connect, Use Ollama and an Ollama "Set it up" replace a managed setup.
 *  The supervisor's servers stop and the record goes, before their writes. */
async function clearManagedRecord(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
  why: string,
): Promise<void> {
  const record = managedRecord(context, deps);
  if (record === undefined) {
    return;
  }
  try {
    await managedRuntime.stopServers(deps.managed?.connectSupervisor ?? connectOrSpawn, context, output, undefined);
    output.appendLine(`[setup] managed stop sent (${why})`);
  } catch (err) {
    output.appendLine(`[setup] managed stop failed (${why}): ${escapeBreaks(String(err))}`);
  }
  // The store file first (other windows read it), then this window lets go.
  await managedRuntime.writing(async () => {
    try {
      await saveManagedRecord(context, deps, undefined, output);
    } catch (err) {
      output.appendLine(`[setup] managed record not cleared (${why}): ${escapeBreaks(String(err))}`);
    }
    managedRuntime.clearFor(context);
  });
  output.appendLine(`[setup] managed record cleared row=${record.rowId} (${why})`);
}

async function connect(context: vscode.ExtensionContext, output: vscode.OutputChannel, deps: SetupModelsDeps): Promise<void> {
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
  await clearManagedRecord(context, output, deps, "connect");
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
  opts: { afterRemoval?: boolean } = {},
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
  // F11: a managed setup is left only once a tier is picked, and before the
  // tier flow writes a tier or a model (J3: Escape changes nothing, so the
  // record stays and nothing is stopped). The provider switch above is
  // provisional (F16): a record routes fn-gen only while the provider is
  // local-openai, so until Escape restores it this window's next rebuild and
  // other windows follow Ollama. The transition defers this window's rebuild.
  let left = false;
  const leaveManaged = async (): Promise<void> => {
    if (!left) {
      left = true;
      await clearManagedRecord(context, output, deps, "use ollama");
    }
  };
  await runTransition(async () => {
    const ok = await writeAll(writes, output);
    output.appendLine(
      `[setup] use ollama: the tier picker` +
        (writes.length === 0
          ? ""
          : ` (${writes.map(([k, v]) => `${k}=${v === undefined ? "cleared" : String(v)}`).join(" ")}${ok ? "" : ", not all applied"})`),
    );
    const outcome = await tierFlow(context, output, deps, leaveManaged)();
    if (outcome === "dismissed" && opts.afterRemoval) {
      // F15: the removed setup is gone, so going back to it would leave fn-gen
      // with no endpoint. The removal committed the move to Ollama.
      output.appendLine("[setup] use ollama dismissed after removal; provider stays ollama");
      return;
    }
    if (outcome === "dismissed" && writes.length > 0) {
      // Model first, provider last, as on the way in.
      for (const [key] of writes) {
        await column80().update(key, before[key as keyof typeof before], vscode.ConfigurationTarget.Global);
      }
      output.appendLine("[setup] use ollama dismissed at the tier picker; fnGenModel and fnGenProvider restored");
    }
    if (outcome === "dismissed") {
      if (managedRecord(context, deps) !== undefined) {
        output.appendLine("[setup] use ollama dismissed: the managed setup is kept and its server left running");
      }
      return;
    }
    // An injected tier flow has no pre-write point; leave it now.
    await leaveManaged();
  });
}

/** The tier flow with this surface's seams, the probe included, so nothing a
 *  test injects is bypassed (review-m1b-l2 #5). Never the first-run item. */
function tierFlow(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
  beforeTierWrites?: () => Promise<void>,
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
  const injected = deps.runTierFlow;
  if (injected) return () => injected(beforeTierWrites ? { beforeTierWrites } : {});
  return (
    (() =>
      runFirstRunFlow(context, output, {
        ...pullDeps(deps),
        ...probeDeps,
        ...(deps.listModels ? { listModels: deps.listModels } : {}),
        ...(deps.fnGenModelChanged ? { fnGenModelChanged: deps.fnGenModelChanged } : {}),
        ...(beforeTierWrites ? { beforeTierWrites } : {}),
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
  const record = managedRecord(context, deps);
  const serverState = record === undefined ? "none" : await managedServerState(context, record, output, deps);
  const { items, actions } = buildItems(surface, rows, record, serverState);
  const leading = recommendation.options[0];
  output.appendLine(
    `[setup] options shown leading=${leading ? leading.row.id : "none"} options=${recommendation.options.length}` +
      ` excluded=${recommendation.excluded.length} current=${currentRowId(rows, record) ?? "none"}` +
      (recommendation.j2 ? " j2=autocomplete-priced" : "") +
      (record !== undefined ? ` managed=${record.rowId}` : ""),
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
      await pickedOption(context, action.option, machine, output, deps);
      return;
    case "driver":
      output.appendLine(`[setup] picked driver update row=${action.option.row.id}`);
      await openGuide(action.option, machine, output, "the driver needs an update first");
      return;
    case "connect":
      await connect(context, output, deps);
      return;
    case "use-ollama":
      await useOllama(context, output, deps);
      return;
    case "autocomplete":
      if (record !== undefined) {
        await managedAutocomplete(context, record, action.next, surface, output, deps);
        return;
      }
      await setAutocomplete(action.next, output);
      return;
    case "stop-server":
      await stopServer(context, output, deps, record);
      return;
    case "start-server":
      await startServer(context, output, deps, record);
      return;
    case "remove-models":
      await removeModels(context, machine, output, deps, record);
      return;
    case "redetect":
      output.appendLine("[setup] re-detect hardware");
      await runSetupModels(context, output, deps);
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
  opts: { below?: { rowId: string; autocomplete: boolean } } = {},
): Promise<void> {
  const surface = await survey(output, deps);
  const below = opts.below;
  if (below !== undefined) {
    // F5/F10 Step down: only the options ranked below the one that ran slow.
    const options = surface.recommendation.options;
    const i = options.findIndex((o) => o.row.id === below.rowId && o.autocomplete === below.autocomplete);
    const rest = i >= 0 ? options.slice(i + 1) : options.filter((o) => o.row.id !== below.rowId);
    const { j2: _j2, ...others } = surface.recommendation;
    surface.recommendation = { ...others, options: rest };
    output.appendLine(`[setup] step down: ${rest.length} option(s) below row=${below.rowId}`);
  }
  await showSurface(context, output, deps, surface);
}

// ---- J3 with a managed record (F7) --------------------------------------------

/** Whether the record's servers run, as the supervisor says (`status`), so
 *  "Start the model server" shows only when they do not. A supervisor that
 *  cannot be reached counts as stopped. The record means the user ratified this
 *  supervisor (G17), so asking it is not a new effect. */
async function managedServerState(
  context: vscode.ExtensionContext,
  record: ManagedRecord,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): Promise<ManagedState> {
  let got: { session: SupervisorSession; fresh: boolean } | undefined;
  try {
    got = await managedRuntime.sessionFor(connectFn(deps), context);
    const st = await got.session.status();
    let state: ManagedState = st.state === "ready" ? "ready" : st.state === "starting" ? "loading" : "stopped";
    // A window that lost its lease routes nowhere whatever the supervisor runs:
    // Start (ensure attach) is how it gets one back.
    const leaseless = got.fresh && managedRuntime.serves(context);
    if (leaseless) {
      state = "stopped";
    }
    output.appendLine(
      `[setup] managed status row=${record.rowId}: ${st.state}${st.setup ? ` running=${st.setup.rowId}` : ""}${leaseless ? " (this window has no session)" : ""}`,
    );
    return state;
  } catch (err) {
    output.appendLine(`[setup] managed status row=${record.rowId}: unreachable (${escapeBreaks(String(err))})`);
    return "stopped";
  } finally {
    if (got?.fresh) {
      got.session.close();
    }
  }
}

function connectFn(deps: SetupModelsDeps): (opts: ConnectOptions) => Promise<SupervisorSession> {
  return deps.managed?.connectSupervisor ?? connectOrSpawn;
}

async function stopServer(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
  record: ManagedRecord | undefined,
): Promise<void> {
  if (record === undefined) {
    return;
  }
  try {
    await managedRuntime.stopServers(connectFn(deps), context, output, record);
    output.appendLine(`[setup] managed stop row=${record.rowId}: model server stopped, record kept`);
    void vscode.window.showInformationMessage(
      'Column 80: the model server is stopped. It starts again when Column 80 next starts, or with "Start the model server" in Set Up Models.',
    );
  } catch (err) {
    output.appendLine(`[setup] managed stop failed row=${record.rowId}: ${escapeBreaks(String(err))}`);
    void vscode.window.showWarningMessage("Column 80: could not stop the model server. The full message is in the output channel.");
  }
}

async function startServer(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
  record: ManagedRecord | undefined,
): Promise<void> {
  if (record === undefined) {
    return;
  }
  output.appendLine(`[setup] managed start row=${record.rowId} mode=attach`);
  try {
    const ready = await managedRuntime.startServers(connectFn(deps), context, output, record);
    output.appendLine(`[setup] managed started row=${record.rowId} genPort=${ready.genPort}`);
  } catch (err) {
    output.appendLine(`[setup] managed start failed row=${record.rowId}: ${escapeBreaks(String(err))}`);
    void vscode.window.showWarningMessage(
      `Column 80: the model server did not start: ${escapeBreaks(err instanceof Error ? err.message : String(err))}`,
    );
  }
}

/** Turn autocomplete on or off for a managed setup: the same flow, for the
 *  record's row with the other half (J2 applied from J3). */
async function managedAutocomplete(
  context: vscode.ExtensionContext,
  record: ManagedRecord,
  next: "on" | "off",
  surface: Surface,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
): Promise<void> {
  const want = next === "on";
  // F15: the other half of the record's row, listed or not. Where autocomplete
  // fits, recommend() lists only the autocomplete half, and turning it off must
  // still work; turning it on still needs the row's FIM model.
  const listed = surface.recommendation.options.find((o) => o.row.id === record.rowId && o.autocomplete === want);
  const row = (deps.rows ?? CATALOGUE).find((r) => r.id === record.rowId);
  const sibling = surface.recommendation.options.find((o) => o.row.id === record.rowId);
  const option = listed ?? (row !== undefined ? optionFor(row, want, sibling?.setUp ?? "automatic") : undefined);
  if (option === undefined) {
    output.appendLine(`[setup] managed autocomplete ${next} refused row=${record.rowId}: no such option on this machine`);
    void vscode.window.showWarningMessage(
      `Column 80: the current model is not offered with autocomplete ${next} on this machine. Pick another option in Set Up Models.`,
    );
    return;
  }
  output.appendLine(`[setup] managed autocomplete ${next} row=${record.rowId}`);
  await runManagedFlow(context, option, surface.machine, output, deps);
}

/** Every pinned artifact, by sha256: what a registration's objects weigh. */
function artifactSizes(rows: readonly CatalogueRow[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const r of rows) {
    for (const a of r.artifacts) {
      sizes.set(a.sha256, a.sizeBytes);
    }
  }
  sizes.set(FIM_ROW.artifact.sha256, FIM_ROW.artifact.sizeBytes);
  return sizes;
}

const ALL_ROWS = "All";

/** "Remove downloaded models": pick a registered row or All, confirm with the
 *  GB freed, unregister + collectGarbage. Removing the record's row stops the
 *  server, clears the record and runs the tier flow. */
async function removeModels(
  context: vscode.ExtensionContext,
  machine: Machine,
  output: vscode.OutputChannel,
  deps: SetupModelsDeps,
  record: ManagedRecord | undefined,
): Promise<void> {
  const md = resolveManaged(context, machine, deps);
  const rows = deps.rows ?? CATALOGUE;
  let registered: Record<string, string[]>;
  try {
    registered = await md.readRegistrations(md.storeDir, md.editorId);
  } catch (err) {
    output.appendLine(`[setup] remove downloads refused: ${escapeBreaks(String(err))}`);
    void vscode.window.showWarningMessage(`Column 80: the downloaded models cannot be read: ${escapeBreaks(String(err))}`);
    return;
  }
  const ids = Object.keys(registered);
  if (ids.length === 0) {
    output.appendLine("[setup] remove downloads: nothing registered by this editor");
    void vscode.window.showInformationMessage("Column 80: no downloaded models are registered by this editor.");
    return;
  }
  const sizes = artifactSizes(rows);
  const nameOf = (id: string): string => rows.find((r) => r.id === id)?.name ?? id;
  const weigh = (objects: readonly string[]): number => objects.reduce((n, o) => n + (sizes.get(o) ?? 0), 0);
  const items: vscode.QuickPickItem[] = ids.map((id) => ({
    label: `${nameOf(id)}${record?.rowId === id ? " (current)" : ""}`,
    description: id,
    detail: `${gb(weigh(registered[id]))} GB`,
  }));
  items.push({ label: ALL_ROWS, detail: "Every model this editor downloaded." });
  const picked = await vscode.window.showQuickPick(items, { title: "Column 80: Remove downloaded models", placeHolder: "Which downloads?" });
  if (picked === undefined) {
    output.appendLine("[setup] remove downloads dismissed");
    return;
  }
  const chosen = picked.label === ALL_ROWS ? ids : ids.filter((id) => picked.description === id);
  if (chosen.length === 0) {
    return;
  }
  // What the removal frees here: objects only the chosen rows list. Another
  // editor's registration can still keep some (C7); the result says what went.
  const kept = new Set(ids.filter((id) => !chosen.includes(id)).flatMap((id) => registered[id]));
  const freed = weigh([...new Set(chosen.flatMap((id) => registered[id]))].filter((o) => !kept.has(o)));
  const names = chosen.map(nameOf).join(", ");
  const yes = await vscode.window.showWarningMessage(
    `Remove ${names}? This frees about ${gb(freed)} GB.`,
    { modal: true },
    "Remove",
  );
  if (yes !== "Remove") {
    output.appendLine(`[setup] remove downloads cancelled rows=${chosen.join(",")}`);
    return;
  }
  const removesCurrent = record !== undefined && chosen.includes(record.rowId);
  // The setup lock, no wait: a setup in flight (in this window or another) has
  // registered its row before its downloads, and removing that row would let
  // garbage collection take what it is fetching.
  let acquired = false;
  try {
    await withFileLock(
      setupLockPath(md.storeDir),
      { label: "setup", what: "removing downloaded models", waitMs: 0, log: (l) => output.appendLine(l) },
      async () => {
        acquired = true;
        if (removesCurrent) {
          await clearManagedRecord(context, output, deps, "remove downloaded models");
        }
        for (const id of chosen) {
          await md.unregister(md.storeDir, md.editorId, id, { log: (l) => output.appendLine(l) });
        }
        const gc = await md.collectGarbage(md.storeDir, { log: (l) => output.appendLine(l) });
        output.appendLine(`[setup] remove downloads rows=${chosen.join(",")} removed=${gc.removed.length} freed=${gc.freedBytes} bytes`);
        void vscode.window.showInformationMessage(`Column 80: removed ${names}. Freed ${gb(gc.freedBytes)} GB.`);
      },
    );
  } catch (err) {
    if (!acquired && err instanceof LockHeldError) {
      output.appendLine(`[setup] remove downloads refused rows=${chosen.join(",")}: a setup is running`);
      void vscode.window.showInformationMessage(REMOVE_WHILE_SETUP);
      return;
    }
    output.appendLine(`[setup] remove downloads failed rows=${chosen.join(",")}: ${escapeBreaks(String(err))}`);
    void vscode.window.showWarningMessage(`Column 80: the downloads were not removed: ${escapeBreaks(String(err))}`);
    return;
  }
  if (removesCurrent) {
    output.appendLine("[setup] the current managed setup was removed; switching to the tier picker");
    await useOllama(context, output, deps, { afterRemoval: true });
  }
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
  return `Column 80 found ${hardwareName(surface.machine, surface.recommendation.summary)}. Set up the smartest models for it?`;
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
