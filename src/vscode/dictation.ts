/**
 * Dictate-then-FIM, the VS Code side. Everything decided lives in `src/core/dictationGesture.ts`
 * (the reducer) and `src/core/dictation.ts` (the cleaner and the comment); this file resolves
 * editor state into events and executes the reducer's actions: the recorder child, the resident
 * recogniser, the speaker mute, the cursor-line decoration, the status bar item, the one
 * FIM request the intent rides on, on a comment site the one edit that puts the sentence in
 * the comment before the tighten command takes over, and on a prose site the one edit that
 * puts the words in the file.
 *
 * Rulings this file carries (session-v65 goal.md): the recogniser is resident from activation
 * and the model downloads through a ratified toast like every other model; the indicator goes
 * live on the first audio buffer; partials render while talking and the heard sentence stays
 * while the ghost lives; a dictated ghost lands the cursor on a fresh line at the block's indent
 * with nothing pressed; Remote is refused with one sentence.
 */
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { CaptureTake, classifyCaptureExit, listCaptureDevices, type TakeResult } from "../core/capture";
import { backtickSpokenNames, isProseLanguage, needsSeparator, partialWindow, refusalSentence, timingLine, virtualComment } from "../core/dictation";
import { docCommentAbove, docStyleFor } from "../core/dictationDoc";
import { IDLE, reduce, type Action, type GestureEvent, type GestureState, type Readiness, type RefusalKind, type Site } from "../core/dictationGesture";
import { commentSyntaxFor, cursorInComment } from "../core/fimComment";
import { fimServesLanguage } from "../core/fimLanguages";
import { SPEECH_MODEL, VAD_MODEL, downloadFile, modelPresent, type SpeechModelSpec } from "../core/modelFile";
import { harvestSpokenNames } from "../core/dictationNames";
import { nativeBinaryPath } from "../core/nativeLayout";
import { Recogniser } from "../core/recogniser";
import { muteSpeakers, type MuteHandle } from "../core/speakerMute";
import { commentScanStart, type ArmedIntent } from "./completionProvider";
import { readConfig } from "./config";
import { isDocumentScheme } from "./documentSchemes";
import { firstLine } from "./toastText";

export const DICTATE_COMMAND = "column80.dictate";
export const SELECT_MIC_COMMAND = "column80.selectMicrophone";
export const DOWNLOAD_MODEL_COMMAND = "column80.downloadSpeechModel";
export const DICTATION_ACCEPTED_COMMAND = "column80.dictationAccepted";
export const DISMISS_DICTATION_GHOST_COMMAND = "column80.dismissDictationGhost";
export const DICTATION_GHOST_CONTEXT = "column80.dictationGhost";
export const RECORDING_CONTEXT = "column80.recording";
/** Raised while the take is decoding or the FIM request is in flight: Escape cancels there too. */
export const DICTATION_BUSY_CONTEXT = "column80.dictationBusy";
export const CANCEL_DICTATION_COMMAND = "column80.cancelDictation";

/** The trailing window a streaming partial decodes, and how often. The spike held a 300ms loop
 *  on a six second window with margin; a longer window costs decode time per tick. */
const PARTIAL_WINDOW_MS = 6000;
const PARTIAL_INTERVAL_MS = 300;
const PULSE_MS = 450;
const REFUSAL_STATUS_MS = 8000;
const DOWNLOADING_STATUS_MS = 5000;
/** How long a cursor move off the site is held after an edit on it, waiting for the accept
 *  command that follows an accepted ghost. */
const ACCEPT_GRACE_MS = 300;
const DECLINED_KEY = "column80.dictation.modelDeclined";
/** How long after the ghost is served the gesture commits it; the editor needs a frame to
 *  draw the item before the commit command can take it. */
const AUTO_COMMIT_DELAY_MS = 120;
/** How long after the auto-commit resolves the gesture waits for the site's edit before it
 *  concludes the editor never drew the item (session-v66: an item ending on an empty line is
 *  dropped silently, and the commit is a no-op). */
const LANDING_GRACE_MS = 300;
/** Commits the watch retries before it concludes nothing landed. The first commit fires 120ms
 *  after the provider returned the item, and a busy host (Pylance's, measured) can render it
 *  later than that; a retry lands it, and only an item the editor refuses three times is one
 *  that was never going to draw. */
const LANDING_RETRIES = 2;
/** How long the heard label stays after the code landed. */
const HEARD_LINGER_MS = 2500;

export interface DictationConfig {
  enabled: boolean;
  microphone: string;
  muteSpeakers: boolean;
  partials: boolean;
  /** Commit the ghost the moment it lands, so the code is in the file and the caret is on
   *  the next line with nothing pressed (the human's ruling, restated on the first real
   *  gesture: "shouldn't it just auto-run FIM and dump the output into the IDE"). Off leaves
   *  the ghost for Tab. */
  autoAccept: boolean;
  /** Resolve the spoken type names into surfaces above the comment. Ruled on by
   *  the pipeline ruling; measured NEGATIVE on 360 sites (phase 7), so it is a
   *  setting rather than a constant. */
  surfaces: boolean;
}

export function readDictationConfig(): DictationConfig {
  const c = vscode.workspace.getConfiguration("column80");
  const s = (key: string, d: string) => {
    const v = c.get<unknown>(key, d);
    return typeof v === "string" ? v : d;
  };
  const b = (key: string, d: boolean) => {
    const v = c.get<unknown>(key, d);
    return typeof v === "boolean" ? v : d;
  };
  return {
    enabled: b("dictation.enabled", true),
    microphone: s("dictation.microphone", ""),
    muteSpeakers: b("dictation.muteSpeakers", true),
    partials: b("dictation.partials", true),
    surfaces: b("dictation.surfaces", false),
    autoAccept: b("dictation.autoAccept", true),
  };
}

export interface DictationWiring {
  armIntent(intent: ArmedIntent): void;
  /** Drop the armed intent without serving it (Escape while requesting). */
  disarmIntent?: () => void;
  /** Whether the latest request at the site was the dictated one; a keystroke request after it
   *  owns whatever the editor draws, and the gesture must not commit that. */
  dictatedIsLatest?: (uri: string, line: number) => boolean;
  /** fn-gen's resolver: undefined at a blank line means the cursor is not inside a function
   *  body, which is what makes the line a declaration site. */
  resolveFunction?: (document: vscode.TextDocument, position: vscode.Position) => Promise<unknown>;
}

/** One indent unit of the file: a tab where the file indents with tabs, else the smallest
 *  space step seen above the line, else four. */
export function indentUnitFor(document: vscode.TextDocument, line: number): string {
  let unit = 0;
  let tabs = false;
  for (let i = Math.min(line, document.lineCount - 1); i >= 0 && i > line - 200; i--) {
    const lead = /^[ \t]*/.exec(document.lineAt(i).text)?.[0] ?? "";
    if (lead.startsWith("\t")) {
      tabs = true;
      break;
    }
    if (lead.length > 0 && (unit === 0 || lead.length < unit)) {
      unit = lead.length;
    }
  }
  return tabs ? "\t" : " ".repeat(unit === 0 ? 4 : unit);
}

/** The `failed` reasons the adapter writes itself. Anything else on a `failed` refusal is an
 *  exception message or recorder stderr, which belongs on the channel, not the status bar. */
const STOP_REASONS: ReadonlySet<string> = new Set([
  "the editor moved away from the dictated line",
  "the dictated line is gone",
  "the editor declined the edit",
]);

const PLATFORM = `${process.platform}-${process.arch}`;

/** The status bar sentence for a refusal. `binary-missing` always names this machine's
 *  platform: on a capture exit the reducer's detail is the recorder's stderr. `site` is what
 *  the take would have written: code goes to the model, text lands as a comment or prose. */
export function refusalStatusText(kind: RefusalKind, detail?: string, site: "code" | "text" = "code"): string {
  switch (kind) {
    case "empty-transcript":
      return site === "text" ? "Column 80: heard nothing, so nothing was written." : refusalSentence(kind, detail);
    case "not-served":
      return detail === undefined || detail === ""
        ? "Column 80: dictation does not run in this language. Add it to column80.fimLanguages to use it here."
        : `Column 80: dictation does not run in ${detail} files. Add ${detail} to column80.fimLanguages to use it here.`;
    case "failed":
      return detail !== undefined && STOP_REASONS.has(detail)
        ? `Column 80: dictation stopped: ${detail}.`
        : "Column 80: dictation stopped on an error. The full message is in the output channel.";
    case "cancelled":
      return "Column 80: dictation cancelled.";
    case "nothing-landed":
      return "Column 80: the dictated code was not inserted. Dictate again.";
    case "binary-missing":
      return refusalSentence(kind, PLATFORM);
    default:
      return refusalSentence(kind, detail);
  }
}

/** The site line after one document change event: each change above it adds its inserted
 *  newlines and removes the line breaks it replaced. A change ending at column 0 of the site
 *  line is above it too when the site's text keeps its column: a whole-line delete, or an
 *  insert that ends in a newline. VS Code reports the ranges of one event against the
 *  document before that event. */
export function siteLineAfter(
  line: number,
  changes: readonly { range: { start: { line: number; character: number }; end: { line: number; character: number } }; text: string }[],
): number {
  let delta = 0;
  for (const change of changes) {
    const { start, end } = change.range;
    const endsAtSiteStart = end.line === line && end.character === 0 && (change.text.endsWith("\n") || (change.text === "" && start.character === 0));
    if (end.line < line || endsAtSiteStart) {
      delta += (change.text.match(/\n/g)?.length ?? 0) - (change.range.end.line - change.range.start.line);
    }
  }
  return Math.max(0, line + delta);
}

function caretAt(selection: vscode.Selection, at: vscode.Position): boolean {
  return selection.isEmpty && selection.active.line === at.line && selection.active.character === at.character;
}

/** A rejection's message, for the channel and the status bar: the `Error: ` prefix is noise there. */
function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface Paths {
  capture: string;
  server: string;
  model: string;
  vad: string;
}

function resolvePaths(context: vscode.ExtensionContext): Paths {
  const exe = process.platform === "win32" ? ".exe" : "";
  const nativeDir = process.env.COLUMN80_NATIVE_DIR;
  const binary = (name: string) =>
    nativeDir !== undefined && nativeDir !== ""
      ? join(nativeDir, `${name}${exe}`)
      : nativeBinaryPath(context.extensionPath, name, process.platform, process.arch);
  // The headless activation stub has no global storage; the real host always does.
  const modelDir = join(context.globalStorageUri?.fsPath ?? join(tmpdir(), "column80"), "speech");
  return {
    capture: binary("column80-capture"),
    server: binary("whisper-server"),
    model: process.env.COLUMN80_WHISPER_MODEL || join(modelDir, SPEECH_MODEL.file),
    vad: process.env.COLUMN80_VAD_MODEL || join(modelDir, VAD_MODEL.file),
  };
}

export class Dictation implements vscode.Disposable {
  private state: GestureState = IDLE;
  private recogniser: Recogniser | undefined;
  private starting: Promise<void> | undefined;
  private take: CaptureTake | undefined;
  private lastTake: TakeResult | undefined;
  private mutePromise: Promise<MuteHandle> | undefined;
  private partialTimer: ReturnType<typeof setInterval> | undefined;
  private partialInFlight = false;
  private pulseTimer: ReturnType<typeof setInterval> | undefined;
  private pulseOn = false;
  private decoration: vscode.TextEditorDecorationType | undefined;
  private indicatorText = "";
  private indicatorMode: "armed" | "live" | "thinking" | "heard" | "off" = "off";
  private readonly statusItem: vscode.StatusBarItem | undefined;
  private micClosedAt = 0;
  /** The caret's column at the press that ARMED the gesture. The reducer's site is
   *  `{uri, line}`; the column is the adapter's, used only by the comment and prose inserts. The stop
   *  press reads a caret too, and that one must not move the insert. */
  private pressCharacter = 0;
  /** The comment insert in flight, so the `tighten` action that follows it in the same action
   *  list can wait for the edit to resolve before the command runs. Resolves the editor the
   *  sentence landed in, or undefined when it did not land. */
  private pendingInsert: Promise<vscode.TextEditor | undefined> | undefined;
  private disposed = false;
  private pendingRoots: string[] = [];
  private pendingKind: "line" | "declaration" = "line";
  private pendingSentence = "";
  private holdMovesUntil = 0;
  private gestureId = 0;
  /** The decode in flight. Escape and every new decode move it on, so a recogniser answer for
   *  a take the user cancelled finds a stale id and is dropped, the way `gestureId` drops a
   *  cancelled FIM answer. */
  private takeId = 0;
  private lingerHeard = false;
  private lingerTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly downloads = new Map<string, Promise<void>>();
  private heldMove: ReturnType<typeof setTimeout> | undefined;
  private landedSinceCommit = false;
  private landingWatch: ReturnType<typeof setTimeout> | undefined;
  private landingAttempts = 0;
  private fimStartedAt = 0;
  private decodeMs = 0;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly paths: Paths;

  private readonly memento: vscode.Memento | undefined;

  constructor(
    context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
    private readonly wiring: DictationWiring,
  ) {
    this.paths = resolvePaths(context);
    this.memento = context.globalState;
    this.statusItem =
      typeof vscode.window.createStatusBarItem === "function"
        ? vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 101)
        : undefined;
    if (this.statusItem !== undefined) {
      this.statusItem.command = DICTATE_COMMAND;
      this.disposables.push(this.statusItem);
    }
  }

  private log(line: string): void {
    this.output.appendLine(line);
  }

  get phase(): GestureState["phase"] {
    return this.state.phase;
  }

  // ---- the recogniser's life

  /** Start the resident recogniser if the model is on disk; otherwise offer the download, and
   *  start once it lands. Never throws: dictation stays refusable, the rest of the extension
   *  is untouched. */
  /** The OFFER is per call, the DOWNLOAD is single-flight. An unanswered activation toast
   *  folds into the notification bell with its promise still pending; a press must put a
   *  fresh toast in front of the user rather than wait on that one (found by the human on the
   *  first try). Whichever toast is clicked first starts the download; the other joins it. */
  ensureReady(offer: boolean, fromPress: boolean = false): Promise<void> {
    return this.ready(offer, fromPress);
  }

  private async ready(offer: boolean, fromPress: boolean): Promise<void> {
    if (!readDictationConfig().enabled) {
      return;
    }
    if (vscode.env.remoteName !== undefined) {
      // Over Remote the extension host is the server and the mic is on the client; nothing
      // here would ever hear, so no download and no resident process (ruling 4).
      this.log("[dictate] remote host: recogniser not started, dictation refuses");
      return;
    }
    // An env override (tests, the measurement rigs) names a file that may be a different upload
    // of the same model, so presence there is existence, not the spec's byte count.
    const speechPresent = await this.speechModelPresent();
    if (!speechPresent) {
      if (!existsSync(this.paths.capture) || !existsSync(this.paths.server)) {
        // A model this machine has no recorder or recogniser to run is a download for nothing.
        this.log("[dictate] recorder binaries missing; model not offered");
        return;
      }
      if (!offer || !(await this.offerModel(fromPress))) {
        return;
      }
    }
    const vadPresent = process.env.COLUMN80_VAD_MODEL ? existsSync(this.paths.vad) : await modelPresent(this.paths.vad, VAD_MODEL);
    if (!vadPresent) {
      // The VAD file is 0.9MB and rides the same consent as the speech model; a failure here
      // costs the silence gate, not dictation.
      await this.fetchModel(VAD_MODEL, this.paths.vad).catch((err) =>
        this.log(`[dictate] vad model download failed: ${String(err)}`),
      );
    }
    await this.startRecogniser();
  }

  /** An env override (tests, the measurement rigs) names a file that may be a different upload
   *  of the same model, so presence there is existence, not the spec's byte count. */
  private speechModelPresent(): Promise<boolean> {
    return process.env.COLUMN80_WHISPER_MODEL
      ? Promise.resolve(existsSync(this.paths.model))
      : modelPresent(this.paths.model, SPEECH_MODEL);
  }

  /** The Download Speech Model command. The press path re-offers through `ensureReady`; this
   *  one says why there is nothing to download instead of returning silently. */
  async downloadSpeechModel(): Promise<void> {
    if (!readDictationConfig().enabled) {
      void vscode.window.showInformationMessage("Column 80: dictation is off. Turn on column80.dictation.enabled first.");
      return;
    }
    if (vscode.env.remoteName !== undefined) {
      void vscode.window.showInformationMessage(refusalSentence("remote"));
      return;
    }
    if (await this.speechModelPresent()) {
      void vscode.window.showInformationMessage("Column 80: the speech model is already downloaded.");
      // Still readies dictation: a missing VAD file is fetched and the recogniser starts.
      await this.ensureReady(false);
      return;
    }
    if (this.downloads.has(this.paths.model)) {
      void vscode.window.showInformationMessage("Column 80: the download is still running. Dictation starts when it finishes.");
      return;
    }
    if (!existsSync(this.paths.capture) || !existsSync(this.paths.server)) {
      void vscode.window.showInformationMessage(refusalSentence("binary-missing", PLATFORM));
      return;
    }
    await this.ensureReady(true, true);
  }

  /** A declined download is remembered, so activation does not ask again every morning; a
   *  press with the model still missing re-offers, because that is the user asking. */
  private async offerModel(fromPress: boolean): Promise<boolean> {
    if (!fromPress && this.memento?.get<boolean>(DECLINED_KEY) === true) {
      this.log(`[dictate] model not offered: declined earlier; the gesture re-offers`);
      return false;
    }
    this.log(`[dictate] model offered model=${SPEECH_MODEL.file} bytes=${SPEECH_MODEL.bytes}`);
    const pick = await vscode.window.showInformationMessage(
      `Column 80: dictation needs a ${Math.round(SPEECH_MODEL.bytes / 1e6)}MB speech model that runs on this machine. Download it?`,
      "Download",
    );
    if (pick !== "Download") {
      this.log(`[dictate] model declined model=${SPEECH_MODEL.file}`);
      await this.memento?.update(DECLINED_KEY, true);
      return false;
    }
    await this.memento?.update(DECLINED_KEY, undefined);
    this.log(`[dictate] model ratified model=${SPEECH_MODEL.file}`);
    try {
      await this.fetchModel(SPEECH_MODEL, this.paths.model);
      return true;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        // The user pressed Cancel on the progress notification: nothing failed.
        this.log(`[dictate] model download cancelled model=${SPEECH_MODEL.file}`);
        return false;
      }
      this.log(`[dictate] model download failed model=${SPEECH_MODEL.file}: ${String(err)}`);
      const reason = err instanceof Error ? err.message : String(err);
      void vscode.window.showWarningMessage(
        `Column 80: the speech model did not download (${firstLine(reason)}). Run "Column 80: Download Speech Model" to try again.`,
      );
      return false;
    }
  }

  private fetchModel(spec: SpeechModelSpec, dest: string): Promise<void> {
    const inFlight = this.downloads.get(dest);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const run = this.fetchModelOnce(spec, dest).finally(() => this.downloads.delete(dest));
    this.downloads.set(dest, run);
    return run;
  }

  private async fetchModelOnce(spec: SpeechModelSpec, dest: string): Promise<void> {
    mkdirSync(join(dest, ".."), { recursive: true });
    if (existsSync(dest)) {
      return;
    }
    const started = Date.now();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: spec === VAD_MODEL ? "Column 80: downloading the voice detection model…" : "Column 80: downloading the speech model…", cancellable: true },
      async (progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        let reported = 0;
        await downloadFile(spec.url, dest, {
          signal: controller.signal,
          sha256: spec.sha256,
          onProgress: (fraction) => {
            if (fraction === undefined) {
              return;
            }
            const pct = Math.floor(fraction * 100);
            if (pct > reported) {
              progress.report({ increment: pct - reported, message: `${pct}%` });
              reported = pct;
            }
          },
        });
      },
    );
    this.log(`[dictate] model done model=${spec.file} ms=${Date.now() - started}`);
  }

  private startRecogniser(): Promise<void> {
    if (this.recogniser?.alive) {
      return Promise.resolve();
    }
    if (this.starting !== undefined) {
      return this.starting;
    }
    this.starting = Recogniser.start({
      binary: this.paths.server,
      model: this.paths.model,
      vadModel: existsSync(this.paths.vad) ? this.paths.vad : undefined,
      log: (line) => this.log(line),
    })
      .then((rec) => {
        this.recogniser = rec;
      })
      .catch(() => undefined)
      .finally(() => {
        this.starting = undefined;
      });
    return this.starting;
  }

  stopRecogniser(): void {
    this.recogniser?.dispose();
    this.recogniser = undefined;
  }

  // ---- events in

  dispatch(event: GestureEvent): void {
    if (event.type === "stopped" && event.failure !== undefined && event.stderr !== undefined && event.stderr !== "") {
      // The status bar shows a fixed sentence for a failed take; the recorder's own words live here.
      this.log(`[dictate] capture stderr: ${event.stderr}`);
    }
    const prior = this.state;
    const step = reduce(prior, event);
    const before = prior.phase;
    this.state = step.state;
    for (const action of step.actions) {
      try {
        this.execute(action, prior);
      } catch (err) {
        this.log(`[dictate] action ${action.type} failed: ${String(err)}`);
      }
    }
    if (before !== this.state.phase) {
      this.syncContextKeys();
      if (this.state.phase === "ghost") {
        this.autoCommit();
      }
    }
  }

  /** The two keybinding gates follow the PHASE, so no path can leave one raised. */
  private syncContextKeys(): void {
    const phase = this.state.phase;
    void vscode.commands.executeCommand("setContext", RECORDING_CONTEXT, phase === "arming" || phase === "recording");
    void vscode.commands.executeCommand("setContext", DICTATION_GHOST_CONTEXT, phase === "ghost");
    void vscode.commands.executeCommand("setContext", DICTATION_BUSY_CONTEXT, phase === "finalising" || phase === "requesting");
  }

  /** Escape. A drawn ghost is hidden first, the way the dismiss command does it; every other
   *  phase is the reducer's call. */
  cancel(): void {
    if (this.landingWatch !== undefined) {
      clearTimeout(this.landingWatch);
      this.landingWatch = undefined;
    }
    if (this.state.phase === "ghost") {
      void vscode.commands.executeCommand("editor.action.inlineSuggest.hide").then(undefined, () => undefined);
    }
    this.takeId += 1;
    this.dispatch({ type: "cancel", now: Date.now() });
  }

  /** The shortcut. Everything the reducer needs to decide is read here, once. */
  press(): void {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined) {
      this.log("[dictate] refused: no active editor");
      void vscode.window.setStatusBarMessage("Column 80: open a file first.", REFUSAL_STATUS_MS);
      return;
    }
    const config = readDictationConfig();
    if (!config.enabled) {
      this.log("[dictate] refused: disabled by column80.dictation.enabled");
      void vscode.window.setStatusBarMessage("Column 80: dictation is off. Turn on column80.dictation.enabled first.", REFUSAL_STATUS_MS);
      return;
    }
    const arms = this.state.phase === "idle" || this.state.phase === "ghost" || this.state.phase === "requesting";
    if (arms && vscode.workspace.fs.isWritableFileSystem?.(editor.document.uri.scheme) === false) {
      // Refused before the recorder starts: the take would only end in a declined edit.
      // undefined means the host does not know the scheme, which is not a refusal.
      this.log(`[dictate] refused: read-only document ${editor.document.uri.toString()}`);
      void vscode.window.setStatusBarMessage("Column 80: this file is read-only, so dictation cannot write to it.", REFUSAL_STATUS_MS);
      return;
    }
    const fimCfg = readConfig();
    if (fimCfg.fimMode !== "off" && !fimCfg.enabled) {
      // Keystroke FIM off, dictation on: the provider serves a dictated request regardless.
      this.log("[dictate] keystroke FIM is off (column80.enabled); the dictated request is served anyway");
    }
    const document = editor.document;
    const position = editor.selection.active;
    const syntax = commentSyntaxFor(document.languageId);
    const inComment =
      syntax !== undefined &&
      cursorInComment(document.getText(new vscode.Range(commentScanStart(document, position), position)), syntax).inComment;
    const indent = /^[ \t]*/.exec(document.lineAt(position.line).text)?.[0] ?? "";
    const ready: Readiness = {
      remote: vscode.env.remoteName !== undefined,
      binaryPresent: existsSync(this.paths.capture) && existsSync(this.paths.server),
      modelPresent: existsSync(this.paths.model),
      recogniserAlive: this.recogniser?.alive === true,
      served: fimServesLanguage(document.languageId, fimCfg.fimLanguages),
      commentRow: syntax !== undefined,
      inComment,
      prose: isProseLanguage(document.languageId),
      fimDisabled: fimCfg.fimMode === "off",
      platform: `${process.platform}-${process.arch}`,
    };
    if (!ready.recogniserAlive && ready.modelPresent && ready.binaryPresent) {
      // A recogniser that died is restarted for the NEXT press; this one refuses honestly.
      void this.startRecogniser();
    }
    const before = this.state.phase;
    this.dispatch({
      type: "press",
      site: { uri: document.uri.toString(), line: position.line },
      languageId: document.languageId,
      indentColumns: indent.replace(/\t/g, "    ").length,
      now: Date.now(),
      ready,
      ghostVisible: before === "ghost",
    });
    if (this.state.phase === "arming" && before !== "arming") {
      this.pressCharacter = position.character;
    }
  }

  onDocumentChanged(e: vscode.TextDocumentChangeEvent): void {
    const phase = this.state.phase;
    if (phase === "arming" || phase === "recording" || phase === "finalising") {
      this.followSite(e);
      return;
    }
    if ((this.state.phase !== "ghost" && this.state.phase !== "requesting") || e.contentChanges.length === 0) {
      return;
    }
    // The Output panel is a text document too, and every channel line the gesture writes
    // changes it; only a real document can be "the site left" (the human's first live
    // gestures went idle on their own log lines).
    if (!isDocumentScheme(e.document.uri.scheme)) {
      return;
    }
    const first = e.contentChanges[0];
    const site = { uri: e.document.uri.toString(), line: first.range.start.line };
    if (this.state.phase === "ghost" && this.state.site !== undefined && site.uri === this.state.site.uri && site.line === this.state.site.line) {
      this.landedSinceCommit = true;
      // An accept lands as an edit on the site line, then the cursor moves to the fresh line,
      // and only THEN does the item's command run. Without a grace the move would read as
      // "site left" and the accept would arrive in idle (measured in the host tier).
      this.holdMovesUntil = Date.now() + ACCEPT_GRACE_MS;
    }
    this.dispatch({ type: "edit", site });
  }

  /** While the take records or decodes, lines added or removed ABOVE the site move it, so the
   *  words land on the line the user pressed on, not on whatever line now has its number. The
   *  reducer has no rule on this: it is a coordinate shift of the site it already holds. An edit
   *  on the site line itself is left to the insert's column clamp. */
  private followSite(e: vscode.TextDocumentChangeEvent): void {
    const site = this.state.site;
    if (site === undefined || e.document.uri.toString() !== site.uri) {
      return;
    }
    const line = siteLineAfter(site.line, e.contentChanges);
    if (line !== site.line) {
      this.state = { ...this.state, site: { ...site, line } };
    }
  }

  onSelectionChanged(e: vscode.TextEditorSelectionChangeEvent): void {
    if (this.state.phase !== "ghost" && this.state.phase !== "requesting") {
      return;
    }
    if (!isDocumentScheme(e.textEditor.document.uri.scheme)) {
      return;
    }
    const site = { uri: e.textEditor.document.uri.toString(), line: e.selections[0].active.line };
    if (this.state.phase === "ghost" && Date.now() < this.holdMovesUntil) {
      if (this.heldMove !== undefined) {
        clearTimeout(this.heldMove);
      }
      this.heldMove = setTimeout(() => {
        this.heldMove = undefined;
        if (this.state.phase === "ghost") {
          this.dispatch({ type: "cursor-moved", site });
        }
      }, ACCEPT_GRACE_MS);
      return;
    }
    this.dispatch({ type: "cursor-moved", site });
  }

  /** The accepted command arrived: the held move, if any, is the accept's own. */
  accepted(): void {
    if (this.heldMove !== undefined) {
      clearTimeout(this.heldMove);
      this.heldMove = undefined;
    }
    if (this.landingWatch !== undefined) {
      clearTimeout(this.landingWatch);
      this.landingWatch = undefined;
    }
    this.holdMovesUntil = 0;
    // The heard label stays on screen a moment after the code lands, so the user can read
    // what the line was written from; the reducer's `off` is deferred for it.
    this.lingerHeard = true;
    this.dispatch({ type: "accepted" });
  }

  /** The ghost landed: commit it now through the editor's own inline-suggest commit, the
   *  same path Tab takes, so the only writes are still the accepted ghost and its newline. */
  private autoCommit(): void {
    if (!readDictationConfig().autoAccept) {
      return;
    }
    setTimeout(() => {
      if (this.state.phase !== "ghost") {
        return;
      }
      this.landedSinceCommit = false;
      this.landingAttempts = 0;
      this.commitAndWatch();
    }, AUTO_COMMIT_DELAY_MS);
  }

  private commitAndWatch(): void {
    const site = this.state.site;
    if (site !== undefined && this.wiring.dictatedIsLatest !== undefined && !this.wiring.dictatedIsLatest(site.uri, site.line)) {
      // A keystroke request at the site came after the dictated one; whatever the editor
      // draws now is that request's, and committing it would land the wrong ghost.
      this.log("[dictate] the dictated ghost was superseded by a keystroke request at the site; not committed");
      void vscode.commands.executeCommand("editor.action.inlineSuggest.hide").then(undefined, () => undefined);
      // The user's own typing replaced the dictated ghost, so there is nothing to report.
      this.dispatch({ type: "dismissed" });
      return;
    }
    this.landingAttempts += 1;
    void Promise.resolve(vscode.commands.executeCommand("editor.action.inlineSuggest.commit")).then(
      () => {
        this.log(this.landingAttempts === 1 ? "[dictate] ghost committed by the gesture" : `[dictate] commit retried (${this.landingAttempts - 1} of ${LANDING_RETRIES}): no edit landed inside the grace`);
        this.watchLanding();
      },
      (err) => {
        // A rejected commit is an attempt that landed nothing; the watch decides, as it does
        // for a resolved one (review finding 3).
        this.log(`[dictate] auto-commit failed: ${String(err)}`);
        this.watchLanding();
      },
    );
  }

  /** The commit resolved. If the site's edit has not arrived by the grace, the editor never
   *  drew the item and the gesture must not sit in `ghost` with a stale label. */
  private watchLanding(): void {
    if (this.landingWatch !== undefined) {
      clearTimeout(this.landingWatch);
    }
    this.landingWatch = setTimeout(() => {
      this.landingWatch = undefined;
      if (this.state.phase !== "ghost") {
        return;
      }
      if (this.landedSinceCommit) {
        // An edit reached the site but the accept command has not: the goal's reasoned third
        // defect. One more grace, then the gesture ends rather than sitting in `ghost`.
        this.landingWatch = setTimeout(() => {
          this.landingWatch = undefined;
          if (this.state.phase === "ghost") {
            // The code is in the buffer, so the take ends as an accept: no refusal to show.
            this.log("[dictate] an edit landed on the site but no accept arrived; the gesture ends");
            this.dispatch({ type: "accepted" });
          }
        }, ACCEPT_GRACE_MS);
        return;
      }
      if (this.landingAttempts <= LANDING_RETRIES) {
        this.commitAndWatch();
        return;
      }
      // An item the editor refused three times will not draw later either; hide whatever it
      // might still hold so no orphan ghost outlives the gesture.
      void vscode.commands.executeCommand("editor.action.inlineSuggest.hide").then(undefined, () => undefined);
      this.dispatch({ type: "nothing-landed" });
    }, LANDING_GRACE_MS);
  }

  // ---- actions out

  /** `prior` is the state the event arrived in; a refusal ends the gesture, so the site it
   *  refused for is only there. An action run outside a dispatch reads the current state. */
  private execute(action: Action, prior: GestureState = this.state): void {
    switch (action.type) {
      case "log":
        this.log(action.line);
        return;
      case "hide-ghost":
        void vscode.commands.executeCommand("editor.action.inlineSuggest.hide").then(undefined, () => undefined);
        return;
      case "mute":
        if (readDictationConfig().muteSpeakers) {
          this.mutePromise = muteSpeakers(process.platform).then((h) => {
            if (h.reason !== undefined) {
              this.log(`[dictate] speakers: ${h.reason}`);
            }
            return h;
          });
        }
        return;
      case "unmute": {
        const pending = this.mutePromise;
        this.mutePromise = undefined;
        void pending?.then((h) => h.restore());
        return;
      }
      case "start-capture":
        this.startCapture();
        return;
      case "stop-capture":
        this.stopCapture();
        return;
      case "disarm-intent":
        // A later answer for this gesture must find nothing to end; the provider must not
        // hand the cancelled comment to the next keystroke request.
        this.gestureId += 1;
        this.wiring.disarmIntent?.();
        return;
      case "abort-capture":
        this.clearPartials();
        this.take?.abort();
        this.take = undefined;
        return;
      case "indicator":
        this.renderIndicator(action.mode, action.text);
        return;
      case "transcribe":
        this.transcribe();
        return;
      case "build-intent":
        this.buildIntent(action.sentence, action.languageId, action.indentColumns);
        return;
      case "trigger-fim":
        this.triggerFim(action.site, action.comment);
        return;
      case "insert-comment":
        this.pendingInsert = this.insertAtCaret(action.site, action.sentence, "comment");
        return;
      case "insert-text":
        void this.insertAtCaret(action.site, action.text, "text");
        return;
      case "tighten": {
        // The reducer lists the tighten right after the insert; the command must not run
        // until the sentence is in the file, and never when it is not.
        const inserted = this.pendingInsert ?? Promise.resolve(undefined);
        this.pendingInsert = undefined;
        void inserted.then((editor) => {
          if (editor !== undefined && !this.disposed) {
            void this.tighten(editor);
          }
        });
        return;
      }
      case "refuse":
        this.refuse(action.kind, action.detail, prior.proseSite === true || prior.commentSite === true ? "text" : "code");
        return;
      default:
        return;
    }
  }

  private startCapture(): void {
    const device = readDictationConfig().microphone;
    const take = CaptureTake.start(this.paths.capture, device === "" ? undefined : device, {
      onFirstBuffer: (ms) => {
        if (this.take === take) {
          this.dispatch({ type: "first-buffer", msSincePress: ms });
          this.startPartials(take);
        }
      },
      onExit: (result) => {
        if (this.take === take) {
          this.clearPartials();
          this.take = undefined;
          this.logCaptureExit(result);
          this.dispatch({
            type: "stopped",
            pcmBytes: result.pcm.length,
            failure: classifyCaptureExit(result.exitCode) ?? "failed",
            stderr: result.stderr,
          });
        }
      },
    });
    this.take = take;
  }

  private stopCapture(): void {
    const take = this.take;
    this.take = undefined;
    this.clearPartials();
    this.micClosedAt = Date.now();
    if (take === undefined) {
      this.dispatch({ type: "stopped", pcmBytes: 0 });
      return;
    }
    void take.stop().then((result) => {
      this.lastTake = result;
      const failure = classifyCaptureExit(result.exitCode);
      if (failure !== undefined) {
        this.logCaptureExit(result);
      }
      this.dispatch(
        failure === undefined
          ? { type: "stopped", pcmBytes: result.pcm.length }
          : { type: "stopped", pcmBytes: result.pcm.length, failure, stderr: result.stderr },
      );
    });
  }

  /** The channel line the failed-take sentence points at, even when the recorder wrote
   *  nothing to stderr. */
  private logCaptureExit(result: TakeResult): void {
    this.log(`[dictate] capture exited code=${result.exitCode ?? "none"} signal=${result.signal ?? "none"}`);
  }

  private startPartials(take: CaptureTake): void {
    if (!readDictationConfig().partials) {
      return;
    }
    this.clearPartials();
    this.partialTimer = setInterval(() => {
      const rec = this.recogniser;
      if (this.partialInFlight || rec === undefined || !rec.alive || this.take !== take) {
        return;
      }
      const pcm = take.pcm;
      const totalMs = pcm.length / 32;
      if (totalMs < 500) {
        return;
      }
      const window = partialWindow(totalMs, PARTIAL_WINDOW_MS);
      this.partialInFlight = true;
      rec
        .transcribe(pcm, { offsetMs: window.offsetMs, durationMs: window.durationMs, vad: false })
        .then((t) => {
          if (this.take === take && this.state.phase === "recording") {
            this.dispatch({ type: "partial", text: (window.offsetMs > 0 ? "… " : "") + t.text.replace(/\s+/g, " ").trim() });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.partialInFlight = false;
        });
    }, PARTIAL_INTERVAL_MS);
  }

  private clearPartials(): void {
    if (this.partialTimer !== undefined) {
      clearInterval(this.partialTimer);
      this.partialTimer = undefined;
    }
  }

  private transcribe(): void {
    const rec = this.recogniser;
    const take = this.lastTake;
    if (rec === undefined || !rec.alive || take === undefined) {
      this.dispatch({ type: "error", message: "the speech recogniser is not running", refusal: { kind: "server-down" } });
      // The sentence says to dictate again in a moment; this is what makes that true.
      void this.startRecogniser();
      return;
    }
    this.takeId += 1;
    const takeId = this.takeId;
    rec
      .transcribe(take.pcm)
      .then(
        (t) => {
          if (takeId !== this.takeId) {
            this.log(`[dictate] dropped the transcript of a cancelled take (decode=${t.decodeMs}ms)`);
            return;
          }
          this.decodeMs = t.decodeMs;
          this.dispatch({ type: "transcript", text: t.text, decodeMs: t.decodeMs });
        },
        (err) => {
          if (takeId === this.takeId) {
            this.dispatch({ type: "error", message: String(err) });
          }
        },
      );
  }

  private buildIntent(sentence: string, languageId: string, indentColumns: number): void {
    void this.buildIntentAsync(sentence, languageId, indentColumns);
  }

  /** A blank line that is not inside a function body is a DECLARATION site: the sentence
   *  becomes the doc comment and stays. Inside a body it is the throwaway line comment. */
  private async siteKind(editor: vscode.TextEditor, line: number): Promise<"line" | "declaration"> {
    if (this.wiring.resolveFunction === undefined) {
      return "line";
    }
    const doc = editor.document;
    if (line >= doc.lineCount || doc.lineAt(line).text.trim() !== "") {
      return "line";
    }
    try {
      const fn = await this.wiring.resolveFunction(doc, new vscode.Position(line, doc.lineAt(line).text.length));
      return fn === undefined ? "declaration" : "line";
    } catch {
      return "line";
    }
  }

  private async buildIntentAsync(sentence: string, languageId: string, indentColumns: number): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const site = this.state.site;
    const kind = editor !== undefined && site !== undefined && docStyleFor(languageId) !== undefined
      ? await this.siteKind(editor, site.line)
      : "line";
    if (this.state.phase !== "requesting") {
      return;
    }
    this.pendingKind = kind;
    this.pendingSentence = sentence;
    const names = editor === undefined ? [] : harvestSpokenNames(editor.document.getText());
    const ticked = backtickSpokenNames(sentence, names);
    if (ticked.matched.length > 0 || ticked.refused.length > 0) {
      this.log(
        `[dictate] backticks: matched=${ticked.matched.map((m) => m.identifier).join(",") || "none"}` +
          ` refused=${ticked.refused.map((r) => `${r.phrase}→${r.identifier}(${r.reason})`).join(",") || "none"}`,
      );
    }
    // At a declaration site the model sees the doc comment itself (Python's docstring goes
    // inside the body, so there the model sees the line comment and the ghost adds the docstring).
    const comment =
      kind === "declaration"
        ? (docCommentAbove(ticked.text, languageId, indentColumns) ?? virtualComment(ticked.text, languageId, indentColumns))
        : virtualComment(ticked.text, languageId, indentColumns);
    if (comment === undefined) {
      this.dispatch({ type: "error", message: `no comment syntax for ${languageId}`, refusal: { kind: "no-comment-row", detail: languageId } });
      return;
    }
    if (kind === "declaration") {
      this.log("[dictate] declaration site: the sentence is the doc comment and stays");
    }
    // The spoken TYPE names go to the resolver first; a ticked function or field name is
    // prose for the model, not a root.
    const typeNames = new Set(names.filter((n) => n.kind === "type").map((n) => n.name));
    this.pendingRoots = readDictationConfig().surfaces
      ? ticked.matched.map((m) => m.identifier).filter((id, i, all) => typeNames.has(id) && all.indexOf(id) === i)
      : [];
    this.dispatch({ type: "intent", comment, matched: ticked.matched.length, refused: ticked.refused.length });
  }

  private triggerFim(site: Site, comment: string): void {
    void this.focusSiteThenTrigger(site, comment);
  }

  /** The inline-suggest trigger acts on the ACTIVE editor. When the mic closes with the
   *  Output panel or a terminal focused (the human was reading the log), the trigger goes
   *  nowhere and the armed intent waits for a click; so the site's editor is brought to the
   *  front first. */
  private async focusSiteThenTrigger(site: Site, comment: string): Promise<void> {
    let editor = vscode.window.activeTextEditor;
    if (editor === undefined || editor.document.uri.toString() !== site.uri) {
      const open = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === site.uri);
      if (open === undefined) {
        this.dispatch({ type: "error", message: "the editor moved away from the dictated line" });
        return;
      }
      try {
        editor = await vscode.window.showTextDocument(open.document, { viewColumn: open.viewColumn, preserveFocus: false });
        this.log("[dictate] focus returned to the dictated editor for the request");
      } catch (err) {
        this.dispatch({ type: "error", message: `could not focus the dictated editor: ${String(err)}` });
        return;
      }
    }
    if (this.state.phase !== "requesting") {
      return;
    }
    this.armAndTrigger(editor, site, comment);
  }

  private armAndTrigger(editor: vscode.TextEditor, site: Site, comment: string): void {
    // A re-record press skips the readiness check, and the setting can flip during the
    // take; arming now would leave the gesture waiting on a provider that serves nothing.
    if (readConfig().fimMode === "off") {
      this.dispatch({ type: "error", message: "tab completion is off (column80.fimMode)", refusal: { kind: "fim-disabled" } });
      return;
    }
    if (site.line >= editor.document.lineCount) {
      this.dispatch({ type: "error", message: "the dictated line is gone" });
      return;
    }
    const line = editor.document.lineAt(site.line).text;
    const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
    const eol = editor.document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    // The caret goes to the press line, and never inside its leading whitespace. A request
    // from column 0 of an indented empty line injects the comment unindented and leaves the
    // indent AFTER the cursor; the model served nothing in the host tier and an unindented
    // ghost Tab would not take for the human. The end of the indent is the proven shape.
    const caret = editor.selection.active;
    const target =
      caret.line !== site.line
        ? editor.document.lineAt(site.line).range.end
        : caret.character < indent.length
          ? new vscode.Position(site.line, indent.length)
          : caret;
    if (!target.isEqual(caret)) {
      editor.selection = new vscode.Selection(target, target);
      if (typeof editor.revealRange === "function") {
        editor.revealRange(new vscode.Range(target, target));
      }
      this.log(`[dictate] caret moved to ${target.line}:${target.character} for the request`);
    }
    this.fimStartedAt = Date.now();
    // Every armed intent is its own gesture for the answer's sake: an earlier intent the
    // provider never consumed answers `false` when it is replaced, and that answer must not
    // end this one.
    this.gestureId += 1;
    const gestureId = this.gestureId;
    this.wiring.armIntent({
      id: gestureId,
      uri: site.uri,
      line: site.line,
      kind: this.pendingKind,
      sentence: this.pendingSentence,
      unit: indentUnitFor(editor.document, site.line),
      comment,
      roots: this.pendingRoots,
      eol,
      indent,
      onServed: (ghost): boolean => {
        if (gestureId !== this.gestureId) {
          this.log(`[dictate] served answer for an earlier gesture ignored (ghost=${ghost})`);
          return false;
        }
        const now = Date.now();
        this.log(
          timingLine({
            pressToFirstBufferMs: this.state.firstBufferMs,
            takeMs: this.micClosedAt - (this.state.pressedAt ?? this.micClosedAt),
            decodeMs: this.decodeMs,
            fimMs: now - this.fimStartedAt,
            micCloseToGhostMs: now - this.micClosedAt,
          }),
        );
        this.dispatch({ type: "served", ghost });
        return true;
      },
    });
    // HIDE, then trigger, always. The explicit trigger preserves whatever item is drawn and
    // re-selects it, with the new item parked behind (docs/architecture/vscode-layer.md, "The
    // explicit trigger preserves the drawn item"); a plain FIM ghost drawn before the press was
    // what the gesture committed on the human's box while the dictated serve sat at index 1.
    void Promise.resolve(vscode.commands.executeCommand("editor.action.inlineSuggest.hide"))
      .then(undefined, () => undefined)
      .then(() => {
        // Escape between the hide and the trigger: the intent is disarmed and the gesture is
        // idle, so a trigger now would be a plain request at the cancelled site.
        if (gestureId !== this.gestureId || this.state.phase !== "requesting") {
          this.log("[dictate] trigger withheld: the gesture ended before the request left");
          return undefined;
        }
        return vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
      })
      .then(undefined, (err) => this.dispatch({ type: "error", message: `the inline suggestion trigger failed: ${String(err)}` }));
  }

  /** The site's editor for the comment insert: the active one on the site's uri, else a
   *  visible one. Nothing is focused; `edit()` works on a visible editor. */
  private siteEditor(site: Site): vscode.TextEditor | undefined {
    const active = vscode.window.activeTextEditor;
    if (active !== undefined && active.document.uri.toString() === site.uri) {
      return active;
    }
    return vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === site.uri);
  }

  /** Put the sentence at the press caret as ONE edit with undo stops on both sides, so Ctrl+Z
   *  takes it back in one step and a comment's tighten edit is its own. Resolves whether the
   *  sentence is in the file; a refusal here reads as the failure it is, not as a crash.
   *  `noun` names the site on the channel: a comment, or prose text. */
  private async insertAtCaret(site: Site, sentence: string, noun: "comment" | "text"): Promise<vscode.TextEditor | undefined> {
    const started = Date.now();
    const editor = this.siteEditor(site);
    // A site with nowhere to land is an insert failure to the user, not a channel-only
    // error: the sentence is lost and the status bar must say so.
    if (editor === undefined) {
      this.log("[dictate] error: the editor moved away from the dictated line");
      this.insertFailed("the editor moved away from the dictated line", noun);
      return undefined;
    }
    if (site.line >= editor.document.lineCount) {
      this.log("[dictate] error: the dictated line is gone");
      this.insertFailed("the dictated line is gone", noun);
      return undefined;
    }
    // The line may have changed since the press; the column clamps to the line as it is now,
    // and the space rule reads the character now before it (`//|` lands `// Sentence.`,
    // `//  |` lands `//  Sentence.`, column 0 gets no space).
    const lineText = editor.document.lineAt(site.line).text;
    const column = Math.min(this.pressCharacter, lineText.length);
    const text = needsSeparator(lineText, column, noun === "text") ? ` ${sentence}` : sentence;
    const at = new vscode.Position(site.line, column);
    // A comment site always takes the caret: the tighten that follows reads it. A prose insert
    // ends the gesture, so a caret the user moved during the decode stays where they put it.
    const takeCaret = noun === "comment" || caretAt(editor.selection, at);
    let applied: boolean;
    try {
      applied = await editor.edit((builder) => builder.insert(at, text), { undoStopBefore: true, undoStopAfter: true });
    } catch (err) {
      this.insertFailed(reasonOf(err), noun);
      return undefined;
    }
    if (!applied) {
      this.insertFailed("the editor declined the edit", noun);
      return undefined;
    }
    if (takeCaret) {
      const after = new vscode.Position(site.line, column + text.length);
      editor.selection = new vscode.Selection(after, after);
    }
    this.log(`[dictate] ${noun} inserted at ${site.uri}:${site.line}:${column} chars=${text.length} insert=${Date.now() - started}ms`);
    this.endHeard();
    return editor;
  }

  private insertFailed(reason: string, noun: "comment" | "text"): void {
    this.log(`[dictate] ${noun} insert failed: ${reason}`);
    this.refuse("failed", reason);
    this.endHeard();
  }

  /** The gesture is already idle when the insert runs, so no reducer `off` follows it; the
   *  heard label lingers here the way it does after an accepted ghost, on the same timer. */
  private endHeard(): void {
    if (this.disposed) {
      return;
    }
    this.lingerHeard = true;
    try {
      this.renderIndicator("off");
    } catch (err) {
      this.log(`[dictate] action indicator failed: ${String(err)}`);
    }
  }

  /** The hand-off: the tighten command as the palette runs it, with the caret already
   *  inside the comment. The command reads the ACTIVE editor, so a sentence that landed in a
   *  visible-only editor (the human was reading the Output panel) brings that editor to the
   *  front first. Its pick, diff and refusals are its own; only a rejection is logged. */
  private async tighten(editor: vscode.TextEditor): Promise<void> {
    if (vscode.window.activeTextEditor !== editor) {
      try {
        await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
        this.log("[dictate] focus returned to the dictated editor for the tighten");
      } catch (err) {
        this.log(`[dictate] tighten skipped: ${reasonOf(err)}`);
        return;
      }
      if (this.disposed) {
        return;
      }
    }
    this.log("[dictate] tighten invoked");
    await Promise.resolve(vscode.commands.executeCommand("column80.tightenDocComment", { source: "dictation" })).then(undefined, (err) =>
      this.log(`[dictate] tighten failed: ${reasonOf(err)}`),
    );
  }

  private refuse(kind: RefusalKind, detail?: string, site: "code" | "text" = "code"): void {
    if (kind === "model-missing") {
      // The offer toast is the message, so the status bar does not repeat it. A download
      // already running is not offered again.
      if (this.downloads.has(this.paths.model)) {
        void vscode.window.setStatusBarMessage("Column 80: the speech model is still downloading.", DOWNLOADING_STATUS_MS);
        return;
      }
      void this.ensureReady(true, true);
      return;
    }
    void vscode.window.setStatusBarMessage(refusalStatusText(kind, detail, site), REFUSAL_STATUS_MS);
  }

  // ---- the indicator

  private renderIndicator(mode: "armed" | "live" | "thinking" | "heard" | "off", text?: string): void {
    if (mode === "off" && this.lingerHeard && this.indicatorMode === "heard") {
      this.lingerHeard = false;
      if (this.lingerTimer !== undefined) {
        clearTimeout(this.lingerTimer);
      }
      this.lingerTimer = setTimeout(() => {
        this.lingerTimer = undefined;
        if (this.indicatorMode === "heard") {
          this.renderIndicator("off");
        }
      }, HEARD_LINGER_MS);
      this.paintStatus();
      this.paintDecoration();
      return;
    }
    this.lingerHeard = false;
    this.indicatorMode = mode;
    this.indicatorText = text ?? "";
    if (mode === "live") {
      if (this.pulseTimer === undefined) {
        this.pulseTimer = setInterval(() => {
          this.pulseOn = !this.pulseOn;
          this.paintDecoration();
        }, PULSE_MS);
      }
    } else {
      if (this.pulseTimer !== undefined) {
        clearInterval(this.pulseTimer);
        this.pulseTimer = undefined;
      }
      this.pulseOn = false;
    }
    this.paintStatus();
    this.paintDecoration();
  }

  private paintStatus(): void {
    const item = this.statusItem;
    if (item === undefined) {
      return;
    }
    switch (this.indicatorMode) {
      case "armed":
        item.text = "$(record) Column 80: opening mic…";
        item.backgroundColor = undefined;
        item.show();
        return;
      case "live":
        item.text = "$(record) Column 80: listening";
        item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
        item.show();
        return;
      case "thinking":
        item.text = "$(sync~spin) Column 80: transcribing…";
        item.backgroundColor = undefined;
        item.show();
        return;
      case "heard":
        item.text = "$(mic) Column 80: heard";
        item.backgroundColor = undefined;
        item.show();
        return;
      default:
        item.hide();
    }
  }

  private paintDecoration(): void {
    const editor = vscode.window.activeTextEditor;
    this.decoration?.dispose();
    this.decoration = undefined;
    if (editor === undefined || this.indicatorMode === "off" || this.indicatorMode === "armed") {
      return;
    }
    const site = this.state.site;
    const line = site !== undefined && site.uri === editor.document.uri.toString() ? site.line : editor.selection.active.line;
    if (line >= editor.document.lineCount) {
      return;
    }
    const glyph =
      this.indicatorMode === "live" ? (this.pulseOn ? "●" : "○") : this.indicatorMode === "thinking" ? "◌" : "🎙";
    // The heard sentence is a LABEL, not code: quoted, prefixed, in the code-lens colour, so it
    // cannot be read as part of the ghost text that renders right before it on the same line.
    const body =
      this.indicatorMode === "live"
        ? this.indicatorText === "" ? "listening…" : this.indicatorText
        : this.indicatorMode === "thinking"
          ? "transcribing…"
          : `heard: “${this.indicatorText}”`;
    this.decoration = vscode.window.createTextEditorDecorationType({
      after: {
        contentText: `    ${glyph} ${body}`,
        color: new vscode.ThemeColor(this.indicatorMode === "live" ? "editorWarning.foreground" : "editorCodeLens.foreground"),
        fontStyle: "italic",
        margin: "0 0 0 2em",
      },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    const end = editor.document.lineAt(line).range.end;
    editor.setDecorations(this.decoration, [new vscode.Range(end, end)]);
  }

  // ---- commands

  async selectMicrophone(): Promise<void> {
    if (!existsSync(this.paths.capture)) {
      void vscode.window.setStatusBarMessage(refusalSentence("binary-missing", PLATFORM), REFUSAL_STATUS_MS);
      return;
    }
    let devices: Awaited<ReturnType<typeof listCaptureDevices>>;
    try {
      devices = await listCaptureDevices(this.paths.capture);
    } catch (err) {
      this.log(`[dictate] device list failed: ${String(err)}`);
      void vscode.window.setStatusBarMessage("Column 80: could not list microphones. The full message is in the output channel.", REFUSAL_STATUS_MS);
      return;
    }
    if (devices.length === 0) {
      void vscode.window.setStatusBarMessage("Column 80: no microphone found. Plug one in and try again.", REFUSAL_STATUS_MS);
      return;
    }
    const current = readDictationConfig().microphone;
    const items: (vscode.QuickPickItem & { name: string })[] = [
      { label: "$(circle-filled) System default", description: current === "" ? "current" : undefined, name: "" },
      ...devices.map((d) => ({
        label: `$(mic) ${d.name}`,
        description: [d.default ? "OS default" : undefined, d.name === current ? "current" : undefined].filter(Boolean).join(", ") || undefined,
        name: d.name,
      })),
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: "Column 80: which microphone should dictation use?" });
    if (pick === undefined) {
      return;
    }
    await vscode.workspace.getConfiguration("column80").update("dictation.microphone", pick.name, vscode.ConfigurationTarget.Global);
    this.log(`[dictate] microphone set to ${pick.name === "" ? "the system default" : JSON.stringify(pick.name)}`);
  }

  dispose(): void {
    // A comment insert still in flight must not hand over to the tighten, or re-arm the
    // heard linger, once the adapter is gone.
    this.disposed = true;
    if (this.lingerTimer !== undefined) {
      clearTimeout(this.lingerTimer);
    }
    if (this.landingWatch !== undefined) {
      clearTimeout(this.landingWatch);
      this.landingWatch = undefined;
    }
    this.state = IDLE;
    this.syncContextKeys();
    if (this.heldMove !== undefined) {
      clearTimeout(this.heldMove);
    }
    this.clearPartials();
    if (this.pulseTimer !== undefined) {
      clearInterval(this.pulseTimer);
    }
    this.take?.abort();
    this.decoration?.dispose();
    void this.mutePromise?.then((h) => h.restore());
    this.stopRecogniser();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

export function registerDictation(
  context: vscode.ExtensionContext,
  output: vscode.OutputChannel,
  wiring: DictationWiring,
): Dictation {
  const dictation = new Dictation(context, output, wiring);
  context.subscriptions.push(
    dictation,
    vscode.commands.registerCommand(DICTATE_COMMAND, () => dictation.press()),
    vscode.commands.registerCommand(SELECT_MIC_COMMAND, () => dictation.selectMicrophone()),
    vscode.commands.registerCommand(DOWNLOAD_MODEL_COMMAND, () => dictation.downloadSpeechModel()),
    vscode.commands.registerCommand(DICTATION_ACCEPTED_COMMAND, (...args: unknown[]) => {
      // A declaration ghost says where the caret belongs: the body line, not the closer.
      const [uriString, , , caretOffset] = args as [string, number, number, number | undefined];
      if (typeof caretOffset === "number") {
        const editor = vscode.window.activeTextEditor;
        if (editor !== undefined && editor.document.uri.toString() === uriString) {
          const at = editor.document.positionAt(caretOffset);
          editor.selection = new vscode.Selection(at, at);
        }
      }
      dictation.accepted();
    }),
    vscode.commands.registerCommand(CANCEL_DICTATION_COMMAND, () => dictation.cancel()),
    vscode.commands.registerCommand(DISMISS_DICTATION_GHOST_COMMAND, async () => {
      await Promise.resolve(vscode.commands.executeCommand("editor.action.inlineSuggest.hide")).catch(() => undefined);
      dictation.dispatch({ type: "dismissed" });
    }),
    vscode.workspace.onDidChangeTextDocument((e) => dictation.onDocumentChanged(e)),
    vscode.window.onDidChangeTextEditorSelection((e) => dictation.onSelectionChanged(e)),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("column80.dictation.enabled")) {
        if (readDictationConfig().enabled) {
          void dictation.ensureReady(true);
        } else {
          dictation.stopRecogniser();
          output.appendLine("[dictate] disabled by setting; recogniser stopped");
        }
      }
    }),
  );
  // No offer here: first activation already asks about the tier and its models, and the first
  // press offers the speech model (Amendment 3, R1). A model on disk still starts the recogniser.
  void dictation.ensureReady(false);
  return dictation;
}

