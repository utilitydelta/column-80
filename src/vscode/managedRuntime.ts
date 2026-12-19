import { existsSync, readFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { CATALOGUE } from "../core/catalogue";
import type { CatalogueRow } from "../core/catalogue";
import {
  LOADING_WAIT_MS,
  MANAGED_RECORD_KEY,
  ManagedRecord,
  ManagedRouteState,
  isManagedRecord,
  managedRoute,
} from "../core/managedRoute";
import { rollBackJournal } from "../core/managedPlan";
import {
  LockHeldError,
  collectGarbage,
  defaultStoreDir,
  deleteJournal,
  editorIdFor,
  journalPath,
  readJournal,
  readRecordFile,
  register,
  setupLockPath,
  unregister,
  withFileLock,
  writeRecordFile,
} from "../core/store";
import { connectExisting, connectOrSpawn } from "../core/supervisor/supervisorClient";
import type { ConnectOptions, SupervisorSession } from "../core/supervisor/supervisorClient";
import type { ManagedSetup, ReadyEvent, SupervisorEvent } from "../core/supervisor/protocol";
import { escapeBreaks } from "../core/errorBound";

// The window's side of a managed setup while its record exists (session-v97
// M2c, m2-surface.md F6, F13): the supervisor session that is this window's
// lease, the latest `ready`, and the status bar. fn-gen and FIM ask `route()`
// where to send a request and `waitReady` for the bounded wait while the model
// loads.
//
// The record's truth is `<store>/records/<editorId>.json` (F13), shared by
// every window of this editor; `sync()` re-reads it when the settings change,
// when the supervisor reports a setup this window did not expect, and when the
// window gains focus. Routing follows what RUNS (`ready.setup`), and a setup
// that differs from this editor's record is shown, never switched.
//
// Nothing here sends `ensure(switch)`, and nothing sends `ensure` on its own
// after a `down`, an `error` or a lost connection (E5): activation and a sync
// attach, and after that only a user gesture starts the servers again.

export type ManagedState = "none" | "loading" | "ready" | "stopped";

const LOADING_TEXT = "$(sync~spin) Column 80: loading model";
const STOPPED_TEXT = "$(warning) Column 80: model server stopped";
const elsewhereText = (name: string): string => `$(warning) Column 80: running ${name} (set up in another editor)`;

export type ConnectFn = (opts: ConnectOptions) => Promise<SupervisorSession>;

/** The record as the store says it (F13): the record file; globalState only
 *  when the file is absent and the store cannot answer. */
export function readManagedRecord(
  context: vscode.ExtensionContext,
  storeDir: string,
  editorId: string,
  log?: (line: string) => void,
): ManagedRecord | undefined {
  const got = readRecordFile(storeDir, editorId);
  if (got.kind === "present") {
    if (isManagedRecord(got.value)) {
      return got.value;
    }
    log?.("[setup] managed record file unreadable; ignored (run Set Up Models to set it up again)");
    return undefined;
  }
  if (got.kind === "absent") {
    return undefined;
  }
  const raw = context.globalState?.get<unknown>(MANAGED_RECORD_KEY);
  return isManagedRecord(raw) ? raw : undefined;
}

/** Writes the record (or clears it) in the store file, then the globalState
 *  copy F1 pins. The file is the truth (F13): when it cannot be written this
 *  throws and globalState is left alone, so the caller fails (a setup rolls
 *  back) instead of reporting a record no window will read. */
export async function writeManagedRecord(
  context: vscode.ExtensionContext,
  storeDir: string,
  editorId: string,
  record: ManagedRecord | undefined,
  log?: (line: string) => void,
): Promise<void> {
  try {
    await writeRecordFile(storeDir, editorId, record);
  } catch (err) {
    log?.(`[setup] managed record file not written: ${escapeBreaks(String(err))}`);
    throw new Error(`the record ${record === undefined ? "could not be cleared" : "could not be written"} in ${storeDir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  await context.globalState?.update(MANAGED_RECORD_KEY, record);
}

export function setupText(s: { rowId: string; autocomplete: boolean } | undefined): string {
  return s === undefined ? "none" : `${s.rowId}${s.autocomplete ? "+autocomplete" : ""}`;
}

function sameSetup(a: ManagedSetup | undefined, b: ManagedSetup | undefined): boolean {
  return a !== undefined && b !== undefined && a.rowId === b.rowId && a.autocomplete === b.autocomplete;
}

function sameRecord(a: ManagedRecord | undefined, b: ManagedRecord | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && sameSetup(a, b) && a.at === b.at);
}

export interface ActivateOpts {
  /** Default `defaultStoreDir` (COLUMN80_STORE_DIR wins). */
  storeDir?: string;
  /** Default `editorIdFor(context.extensionPath)`. */
  editorId?: string;
  /** The journal rollback's store calls (tests). */
  store?: { register: typeof register; unregister: typeof unregister; collectGarbage: typeof collectGarbage };
  /** Connect to a running supervisor without ever spawning one. Default
   *  `connectExisting`. Used to re-adopt after `lost` and by a journal rollback. */
  connectOnly?: ConnectFn;
}

export class ManagedRuntime {
  private record: ManagedRecord | undefined;
  private ready: Pick<ReadyEvent, "genPort" | "genPid" | "fimPort" | "fimPid" | "setup"> | undefined;
  private state: ManagedState = "none";
  private problem: string | undefined;
  private session: SupervisorSession | undefined;
  private unbind: Array<() => void> = [];
  private readonly listeners = new Set<() => void>();
  private readonly waiters = new Set<() => void>();
  private status: vscode.StatusBarItem | undefined;
  private output: vscode.OutputChannel | undefined;
  private context: vscode.ExtensionContext | undefined;
  private connect: ConnectFn = connectOrSpawn;
  private connectOnly: ConnectFn = connectExisting;
  /** An attach or a re-adopt is connecting: no second one starts. */
  private connecting = false;
  /** The in-flight setup of this editor last logged, so it is said once. */
  private saidOwnFlow: string | undefined;
  private storeDir: string | undefined;
  private editorId: string | undefined;
  private storeFns: Required<ActivateOpts>["store"] = { register, unregister, collectGarbage };
  /** This window's own record writes and switches in flight: no sync, no
   *  "another editor" while they run. */
  private quiet = 0;
  private ownSwitch: ManagedSetup | undefined;
  /** The mismatch last logged, so it is said once. */
  private saidElsewhere: string | undefined;

  /** The setup the servers run now, or the record's while nothing is ready. */
  runningSetup(): ManagedSetup | undefined {
    if (this.record === undefined) {
      return undefined;
    }
    return this.state === "ready" && this.ready !== undefined ? this.ready.setup : this.record;
  }

  /** Where fn-gen and FIM go: what RUNS (F13). A stopped server routes as
   *  loading, so a request refuses with the not-ready wording; `waitReady` does
   *  not wait for it. */
  route(): ManagedRouteState {
    const ready = this.state === "ready" ? this.ready : undefined;
    const record = this.record === undefined || ready === undefined ? this.record : { ...this.record, ...ready.setup };
    return managedRoute(record, ready);
  }

  /** A managed setup owns FIM: a record whose own setup, or what runs, has
   *  autocomplete. Then FIM goes to the managed route and refuses with the
   *  not-ready wording while no FIM base exists (loading, what runs has no FIM
   *  server, another editor's setup): it never falls back to Ollama, which
   *  would load a second model on a GPU sized as dedicated. Only R→none hands
   *  FIM back to `generateFim`. */
  fimActive(): boolean {
    return this.record !== undefined && (this.record.autocomplete || this.runningSetup()?.autocomplete === true);
  }

  currentRecord(): ManagedRecord | undefined {
    return this.record;
  }

  currentState(): ManagedState {
    return this.state;
  }

  lastProblem(): string | undefined {
    return this.problem;
  }

  /** The catalogue row of what runs (or the record), for its context window. */
  recordRow(rows: readonly CatalogueRow[] = CATALOGUE): CatalogueRow | undefined {
    const id = this.runningSetup()?.rowId;
    return id === undefined ? undefined : rows.find((r) => r.id === id);
  }

  liveSession(): SupervisorSession | undefined {
    return this.session;
  }

  /** Called on every change of record, state or ports. Returns an unsubscribe. */
  onDidChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Resolves when the server is ready, the wait is over, `signal` aborts, or
   *  there is nothing to wait for (no record, or stopped: only a gesture starts
   *  it again). */
  waitReady(ms: number = LOADING_WAIT_MS, signal?: AbortSignal): Promise<void> {
    if (this.record === undefined || this.state !== "loading" || signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      (timer as { unref?: () => void }).unref?.();
      this.waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** Listeners first, so a fn-gen rebuild is already under way when a waiting
   *  request resumes; then the waiters. */
  private fire(): void {
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch (err) {
        this.output?.appendLine(`[setup] managed listener failed: ${escapeBreaks(String(err))}`);
      }
    }
    if (this.state !== "loading") {
      for (const w of [...this.waiters]) {
        w();
      }
    }
  }

  /** What runs differs from this editor's record, and not by this window's own
   *  switch. */
  private elsewhere(): ManagedSetup | undefined {
    const running = this.state === "ready" ? this.ready?.setup : undefined;
    if (this.record === undefined || running === undefined || sameSetup(running, this.record) || sameSetup(running, this.ownSwitch)) {
      this.saidOwnFlow = undefined;
      return undefined;
    }
    if (this.editorFlowStarts(running)) {
      // Another window of THIS editor is setting it up (its journal names it):
      // not another editor's doing. Its record write syncs this window after.
      const key = setupText(running);
      if (this.saidOwnFlow !== key) {
        this.saidOwnFlow = key;
        this.output?.appendLine(`[setup] managed server runs ${key}: another window of this editor is setting it up`);
      }
      return undefined;
    }
    return running;
  }

  /** The store's setup journal is this editor's and starts `setup`. */
  private editorFlowStarts(setup: ManagedSetup): boolean {
    const w = this.where();
    if (w === undefined) {
      return false;
    }
    try {
      const j = JSON.parse(readFileSync(journalPath(w.storeDir), "utf8")) as { editorId?: unknown; to?: ManagedSetup };
      return j.editorId === w.editorId && sameSetup(j.to, setup);
    } catch {
      return false;
    }
  }

  private ensureStatusItem(): vscode.StatusBarItem | undefined {
    if (this.status === undefined) {
      if (typeof vscode.window.createStatusBarItem !== "function") {
        return undefined;
      }
      this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
      this.context?.subscriptions.push(this.status);
    }
    return this.status;
  }

  private showStatus(): void {
    const other = this.elsewhere();
    if (other === undefined) {
      this.saidElsewhere = undefined;
    }
    if (this.state !== "loading" && this.state !== "stopped" && other === undefined) {
      this.status?.hide();
      return;
    }
    const item = this.ensureStatusItem();
    if (item === undefined) {
      return;
    }
    if (other !== undefined) {
      const name = CATALOGUE.find((r) => r.id === other.rowId)?.name ?? other.rowId;
      item.text = elsewhereText(name);
      item.tooltip = `Another editor set up ${name}${other.autocomplete ? " with autocomplete" : ""}; Column 80 uses it. Click to open Set Up Models.`;
      item.command = "column80.setUpModels";
      const key = setupText(other);
      if (this.saidElsewhere !== key) {
        this.saidElsewhere = key;
        this.output?.appendLine(
          `[setup] managed server runs ${key}; this editor's record is ${setupText(this.record)} (set up in another editor); routing to what runs`,
        );
      }
    } else if (this.state === "loading") {
      item.text = LOADING_TEXT;
      item.tooltip = "Column 80 is starting its model server.";
      item.command = undefined;
    } else {
      item.text = STOPPED_TEXT;
      item.tooltip = `Column 80's model server is not running${this.problem ? `: ${this.problem}` : ""}. Click to open Set Up Models.`;
      item.command = "column80.setUpModels";
    }
    item.show();
  }

  private setState(state: ManagedState, problem?: string): void {
    this.state = state;
    this.problem = problem;
    if (state !== "ready") {
      this.ready = undefined;
    }
    this.showStatus();
    this.fire();
  }

  private onReady(m: ReadyEvent): void {
    if (this.record === undefined) {
      return;
    }
    const same =
      this.state === "ready" &&
      this.ready?.genPort === m.genPort &&
      this.ready?.fimPort === m.fimPort &&
      this.ready?.genPid === m.genPid &&
      sameSetup(this.ready?.setup, m.setup);
    if (same) {
      return;
    }
    this.ready = { genPort: m.genPort, genPid: m.genPid, fimPort: m.fimPort, fimPid: m.fimPid, setup: m.setup };
    this.state = "ready";
    this.problem = undefined;
    this.output?.appendLine(
      `[setup] managed ready row=${m.setup.rowId} genPort=${m.genPort}${m.fimPort !== undefined ? ` fimPort=${m.fimPort}` : ""}`,
    );
    this.showStatus();
    this.fire();
  }

  private onProblem(reason: string): void {
    if (this.record === undefined) {
      return;
    }
    this.output?.appendLine(`[setup] managed server stopped: ${escapeBreaks(reason)}`);
    this.setState("stopped", reason);
  }

  /** A supervisor event about a setup this window did not expect: the record
   *  may have changed in another window (F13). */
  private unexpected(setup: ManagedSetup | undefined): boolean {
    return this.quiet === 0 && !sameSetup(setup, this.ownSwitch) && (setup === undefined || !sameSetup(setup, this.record));
  }

  /** This window holds a live supervisor session (its lease). */
  hasLiveSession(context: vscode.ExtensionContext): boolean {
    return this.context === context && this.session !== undefined;
  }

  /** This runtime serves `context`'s window (it was activated there). */
  serves(context: vscode.ExtensionContext): boolean {
    return this.context === context;
  }

  /** Contexts whose deactivation drops the lease and the status bar. */
  private readonly owned = new WeakSet<object>();

  private own(context: vscode.ExtensionContext): void {
    if (!this.owned.has(context)) {
      this.owned.add(context);
      context.subscriptions?.push({ dispose: () => this.dispose() });
    }
  }

  private bind(s: SupervisorSession): void {
    if (this.context !== undefined) {
      this.own(this.context);
    }
    if (this.session === s) {
      return;
    }
    this.dropSession();
    this.session = s;
    this.unbind = [
      s.on("ready", (m) => {
        const r = m as ReadyEvent;
        if (this.unexpected(r.setup)) {
          this.sync("supervisor ready");
        }
        this.onReady(r);
      }),
      s.on("starting", (m) => {
        if (this.unexpected((m as { setup?: ManagedSetup }).setup)) {
          this.sync("supervisor starting");
        }
        if (this.record !== undefined && this.state !== "loading") {
          this.setState("loading");
        }
      }),
      s.on("down", (m) => {
        if (this.unexpected(undefined)) {
          this.sync("supervisor down");
        }
        this.onProblem((m as { reason: string }).reason);
      }),
      s.on("error", (m) => {
        if (this.unexpected(undefined)) {
          this.sync("supervisor error");
        }
        this.onProblem((m as { reason: string }).reason);
      }),
      s.on("log", (m) => this.output?.appendLine((m as Extract<SupervisorEvent, { ev: "log" }>).line)),
      s.on("lost", () => {
        if (this.session === s) {
          this.unbind = [];
          this.session = undefined;
        }
        this.onProblem("the model server's supervisor connection was lost");
      }),
    ];
  }

  private dropSession(): void {
    for (const u of this.unbind) {
      u();
    }
    this.unbind = [];
    const s = this.session;
    this.session = undefined;
    s?.close();
  }

  connectOptions(context: vscode.ExtensionContext | undefined = this.context): ConnectOptions {
    const extensionPath = context?.extensionPath ?? path.resolve(__dirname, "..");
    const version = (context as { extension?: { packageJSON?: { version?: unknown } } } | undefined)?.extension?.packageJSON?.version;
    return {
      supervisorJs: path.join(extensionPath, "dist", "supervisor.js"),
      clientVersion: typeof version === "string" ? version : "0.0.0",
    };
  }

  /** Where this window's record lives. */
  where(): { storeDir: string; editorId: string } | undefined {
    return this.storeDir === undefined || this.editorId === undefined ? undefined : { storeDir: this.storeDir, editorId: this.editorId };
  }

  private load(): ManagedRecord | undefined {
    const w = this.where();
    if (w === undefined || this.context === undefined) {
      return this.record;
    }
    return readManagedRecord(this.context, w.storeDir, w.editorId, (l) => this.output?.appendLine(l));
  }

  /** Activation (F6, F13, F14): load the record; roll back a setup a dead
   *  window left (its journal) when no live window holds the setup lock; with a
   *  record, connect or spawn the supervisor and `ensure(attach)` once. Returns
   *  at once: the rest runs in the background and the status bar says "loading
   *  model" until `ready`. */
  activate(
    context: vscode.ExtensionContext,
    output: vscode.OutputChannel,
    connect: ConnectFn = connectOrSpawn,
    opts: ActivateOpts = {},
  ): void {
    if (this.context !== context) {
      // A lease belongs to the window it was taken in.
      this.dropSession();
      this.record = undefined;
    }
    this.context = context;
    this.output = output;
    this.connect = connect;
    this.storeDir = opts.storeDir ?? defaultStoreDir(process.platform, process.env, os.homedir());
    this.editorId = opts.editorId ?? editorIdFor(context.extensionPath ?? path.resolve(__dirname, ".."));
    if (opts.store !== undefined) {
      this.storeFns = opts.store;
    }
    if (opts.connectOnly !== undefined) {
      this.connectOnly = opts.connectOnly;
    }
    const record = this.load();
    const journal = existsSync(journalPath(this.storeDir));
    if (record !== undefined) {
      this.record = record;
      output.appendLine(
        `[setup] managed record row=${record.rowId} autocomplete=${record.autocomplete ? "on" : "off"}: attaching to the model server`,
      );
      this.setState("loading");
      this.own(context);
    }
    if (record === undefined && !journal) {
      return;
    }
    void (async () => {
      if (journal) {
        await this.recoverJournal();
      }
      if (this.record !== undefined && this.record === record) {
        await this.attach(record);
      }
    })();
  }

  /** F14: a leftover journal, rolled back by whoever holds the setup lock. A
   *  live holder (another window mid-setup) owns its journal: left alone. */
  private async recoverJournal(): Promise<void> {
    const w = this.where();
    if (w === undefined) {
      return;
    }
    const log = (l: string): void => this.output?.appendLine(l);
    let opened: SupervisorSession | undefined;
    try {
      await withFileLock(setupLockPath(w.storeDir), { label: "setup", what: "setting up a model", waitMs: 0, log }, async () => {
        await recoverJournalLocked(w.storeDir, {
          ...this.storeFns,
          log,
          recordOf: (editorId) => (this.context === undefined ? undefined : readManagedRecord(this.context, w.storeDir, editorId)),
          // Never spawns (Invariant 3): a rollback that needs the supervisor
          // finds a running one or finds none.
          session: async () => (opened ??= this.session ?? (await this.connectOnly(this.connectOptions(this.context)))),
        });
      });
    } catch (err) {
      if (err instanceof LockHeldError) {
        log("[setup] managed journal left to the window setting up a model now");
      } else {
        log(`[setup] managed journal not rolled back: ${escapeBreaks(String(err))}`);
      }
    }
    // The rollback's connection becomes the lease when there is a record to
    // attach; otherwise it closes.
    if (opened !== undefined && opened !== this.session) {
      if (this.record !== undefined) {
        this.bind(opened);
      } else {
        opened.close();
      }
    }
  }

  /** `ensure(attach)` for `record` on the live session or a new one. */
  private async attach(record: ManagedRecord): Promise<void> {
    this.connecting = true;
    try {
      const s = this.session ?? (await this.connect(this.connectOptions(this.context)));
      if (this.record !== record) {
        if (s !== this.session) {
          s.close();
        }
        return;
      }
      this.bind(s);
      const ready = await s.ensure({ rowId: record.rowId, autocomplete: record.autocomplete }, "attach");
      if (this.record === record) {
        this.onReady(ready);
      }
    } catch (err) {
      if (this.record === record) {
        this.onProblem(err instanceof Error ? err.message : String(err));
      }
    } finally {
      this.connecting = false;
    }
  }

  /** A window with a record and no session (its supervisor connection was
   *  lost): connect to a supervisor that is already running, never spawning
   *  one and never sending `ensure` (E5). One that answers becomes the lease:
   *  its `status` says what runs (adopted as `ready`) or that nothing does
   *  (stopped). None answering leaves the window stopped. */
  private async reattach(): Promise<void> {
    const record = this.record;
    if (record === undefined || this.session !== undefined || this.connecting) {
      return;
    }
    this.connecting = true;
    try {
      let s: SupervisorSession;
      try {
        s = await this.connectOnly(this.connectOptions(this.context));
      } catch (err) {
        this.output?.appendLine(`[setup] managed reattach: no supervisor answers; still stopped (${escapeBreaks(err instanceof Error ? err.message : String(err))})`);
        return;
      }
      if (this.record !== record || this.session !== undefined) {
        s.close();
        return;
      }
      this.bind(s);
      const st = await s.status();
      if (this.record !== record || this.session !== s) {
        return;
      }
      if (st.state === "ready" && st.setup !== undefined && st.genPort !== undefined && st.genPid !== undefined) {
        this.output?.appendLine(`[setup] managed reattached to the supervisor: ${setupText(st.setup)} runs`);
        this.onReady({
          ev: "ready",
          genPort: st.genPort,
          genPid: st.genPid,
          ...(st.fimPort !== undefined ? { fimPort: st.fimPort } : {}),
          ...(st.fimPid !== undefined ? { fimPid: st.fimPid } : {}),
          setup: st.setup,
          gen: st.gen,
        });
      } else if (st.state === "starting") {
        this.output?.appendLine("[setup] managed reattached to the supervisor: a model is starting");
        this.setState("loading");
      } else {
        this.output?.appendLine(`[setup] managed reattached to the supervisor: nothing runs (${st.state})`);
        this.setState("stopped", "nothing is running");
      }
    } catch (err) {
      this.output?.appendLine(`[setup] managed reattach failed: ${escapeBreaks(String(err))}`);
    } finally {
      this.connecting = false;
    }
  }

  /** F13: re-read the record and adopt a change another window made: none→R
   *  attaches, R→none drops the session (fn-gen follows the settings, FIM goes
   *  back to Ollama), R→R′ attaches to R′. Never switches. */
  sync(why: string): void {
    if (this.context === undefined || this.where() === undefined || this.quiet > 0) {
      return;
    }
    const next = this.load();
    const cur = this.record;
    if (sameRecord(cur, next)) {
      if (next !== undefined && this.session === undefined) {
        void this.reattach();
      }
      return;
    }
    this.output?.appendLine(`[setup] managed record synced ${setupText(cur)} -> ${setupText(next)} (${why})`);
    if (next === undefined) {
      this.record = undefined;
      this.dropSession();
      this.setState("none");
      return;
    }
    this.record = next;
    this.own(this.context);
    if (cur !== undefined && sameSetup(cur, next) && this.state === "ready") {
      this.showStatus();
      this.fire();
      return;
    }
    this.setState("loading");
    void this.attach(next);
  }

  /** Runs `fn` (a record write of this window's own) with sync held off. */
  async writing<T>(fn: () => Promise<T>): Promise<T> {
    this.quiet += 1;
    try {
      return await fn();
    } finally {
      this.quiet -= 1;
    }
  }

  /** This window is switching the supervisor to `setup` (its own flow): its
   *  events are not another window's doing. */
  beginOwnSwitch(setup: ManagedSetup): void {
    this.ownSwitch = { rowId: setup.rowId, autocomplete: setup.autocomplete };
  }

  endOwnSwitch(): void {
    this.ownSwitch = undefined;
    this.showStatus();
  }

  /** The flow's success: this window's record is now `record`, served by
   *  `session` at `ready`. The session becomes the window's lease. */
  adopt(
    context: vscode.ExtensionContext,
    output: vscode.OutputChannel,
    record: ManagedRecord,
    session: SupervisorSession,
    ready: ReadyEvent,
  ): void {
    if (this.context !== context) {
      this.dropSession();
      this.context = context;
    }
    this.output = output;
    this.record = record;
    this.bind(session);
    this.state = "loading";
    this.onReady(ready);
  }

  /** The state as `context`'s window sees it: "none" for a context this
   *  runtime does not serve. */
  stateFor(context: vscode.ExtensionContext): ManagedState {
    return this.context === context ? this.state : "none";
  }

  /** The session to use for a gesture in `context`'s window: the live one, or a
   *  new connection (`fresh`, the caller closes it unless it is adopted). */
  async sessionFor(connect: ConnectFn, context?: vscode.ExtensionContext): Promise<{ session: SupervisorSession; fresh: boolean }> {
    if (this.session !== undefined && (context === undefined || context === this.context)) {
      return { session: this.session, fresh: false };
    }
    return { session: await connect(this.connectOptions(context ?? this.context)), fresh: true };
  }

  /** Sends `stop` to the supervisor for `context`'s window. With `keepRecord`
   *  ("Stop the model server") the record stays and the status bar says
   *  stopped; otherwise the caller is clearing the record. */
  async stopServers(
    connect: ConnectFn,
    context: vscode.ExtensionContext,
    output: vscode.OutputChannel,
    record: ManagedRecord | undefined,
  ): Promise<void> {
    const { session, fresh } = await this.sessionFor(connect, context);
    this.quiet += 1;
    try {
      await session.stop();
    } finally {
      this.quiet -= 1;
      if (fresh) {
        session.close();
      }
    }
    if (record !== undefined && this.context === context) {
      this.output = output;
      this.record = record;
      this.setState("stopped", "stopped from Set Up Models");
    }
  }

  /** "Start the model server": `ensure(attach)` for the record, a user gesture.
   *  The session becomes the window's lease. */
  async startServers(
    connect: ConnectFn,
    context: vscode.ExtensionContext,
    output: vscode.OutputChannel,
    record: ManagedRecord,
  ): Promise<ReadyEvent> {
    const { session } = await this.sessionFor(connect, context);
    if (this.context !== context) {
      this.dropSession();
      this.context = context;
    }
    this.output = output;
    this.record = record;
    this.bind(session);
    this.setState("loading");
    try {
      const ready = await session.ensure({ rowId: record.rowId, autocomplete: record.autocomplete }, "attach");
      this.onReady(ready);
      return ready;
    } catch (err) {
      this.onProblem(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }

  /** `record`'s servers are not running and nothing will restart them without
   *  a gesture (a failed switch that could not put them back). */
  markStopped(context: vscode.ExtensionContext, output: vscode.OutputChannel, record: ManagedRecord, reason: string): void {
    if (this.context !== context) {
      this.dropSession();
      this.context = context;
    }
    this.output = output;
    this.record = record;
    this.setState("stopped", reason);
  }

  /** The record is gone: drop the lease, stop routing to the managed server. */
  clearFor(context: vscode.ExtensionContext): void {
    if (this.context !== context) {
      return;
    }
    this.record = undefined;
    this.dropSession();
    this.setState("none");
  }

  dispose(): void {
    this.dropSession();
    for (const w of [...this.waiters]) {
      w();
    }
    this.status?.dispose();
    this.status = undefined;
  }
}

/** F14: inside the setup lock, roll back a leftover journal and delete it.
 *  Shared by activation and a new flow. Returns whether one was there. */
export async function recoverJournalLocked(
  storeDir: string,
  deps: {
    register: typeof register;
    unregister: typeof unregister;
    collectGarbage: typeof collectGarbage;
    session: () => Promise<SupervisorSession>;
    recordOf: (editorId: string) => ManagedRecord | undefined;
    restored?: (editorId: string, ready: ReadyEvent) => void;
    log: (line: string) => void;
  },
): Promise<boolean> {
  const j = await readJournal(storeDir);
  if (j === undefined) {
    return false;
  }
  if (j === "corrupt") {
    deps.log("[setup] managed journal unreadable; deleted without a rollback");
    await deleteJournal(storeDir);
    return true;
  }
  const record = deps.recordOf(j.editorId);
  const out = await rollBackJournal(storeDir, j, {
    register: deps.register,
    unregister: deps.unregister,
    collectGarbage: deps.collectGarbage,
    session: deps.session,
    ...(record !== undefined ? { record } : {}),
    log: deps.log,
  });
  if (out.restored !== undefined) {
    deps.restored?.(j.editorId, out.restored);
  }
  await deleteJournal(storeDir);
  return true;
}

/** One per extension host. */
export const managedRuntime = new ManagedRuntime();

/** fn-gen's view while a record exists: the route and the running row's
 *  context window (G10), or undefined without a record. */
export function managedFnGenTarget(): { route: ManagedRouteState; ctx?: number } | undefined {
  const running = managedRuntime.runningSetup();
  if (running === undefined) {
    return undefined;
  }
  const row = managedRuntime.recordRow();
  const ctx = row === undefined ? undefined : running.autocomplete && row.fim ? row.fim.ctx : row.ctx;
  return { route: managedRuntime.route(), ...(ctx !== undefined ? { ctx } : {}) };
}

/** The bounded wait every fn-gen gesture takes while the managed model loads. */
export function waitManagedReady(): Promise<void> {
  return managedRuntime.waitReady(LOADING_WAIT_MS);
}
