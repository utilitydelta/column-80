/**
 * The window side of the model-server supervisor (session-v97 M2b,
 * spikes/lifecycle client.js): connect to the per-user supervisor, or start
 * one under an O_EXCL spawn lock. The open connection is the window's lease;
 * there is nothing to heartbeat.
 *
 * Protocol convergence (m2-surface.md M2b): every connection opens with
 * `hello`. A supervisor speaking an older protocol retires after stopping its
 * servers and this client waits for it to go, then starts its own. A
 * supervisor speaking a newer protocol is used when this build supports it;
 * otherwise `connectOrSpawn` throws `SupervisorVersionError` and starts
 * nothing. An older client that finds a fresh `retired.json` naming a newer
 * protocol does not spawn either: it waits for the newer window's supervisor,
 * so the two never take turns replacing each other.
 *
 * Usage (M2c): `const s = await connectOrSpawn({ supervisorJs, clientVersion })`,
 * `s.on("ready", ...)` to follow restarts and switches (ready events repeat a
 * `gen` harmlessly), `await s.ensure(setup, "attach")`. On `lost` the
 * supervisor is gone: call `connectOrSpawn` again.
 *
 * Nothing here ever sends `ensure` by itself (m2-surface.md E5). After a
 * `down` ("crashed repeatedly", "stopped") or an `error`, `lastProblem` holds
 * the reason until the next `ready`; a window shows it and calls `ensure` again
 * only on a user gesture or its next activation, never from a failed fn-gen or
 * FIM request. That is what lets the supervisor's crash backoff hold.
 *
 * A window whose store dir differs from the running supervisor's gets
 * `SupervisorStoreMismatchError` (E6) and keeps to its own guide path.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import type * as net from "node:net";
import * as os from "node:os";
import { PROTO, SUPPORTED_PROTOS, lineReader } from "./protocol";
import type { DownEvent, EnsureMode, HelloEvent, ManagedSetup, ReadyEvent, StatusEvent, SupervisorEvent } from "./protocol";
import { LockHeldError, defaultStoreDir, withFileLock } from "../store";
import { defaultRuntimeDir, ensureRuntimeDir, rendezvousPaths, sleep, supervisorEnv, tryConnect } from "./rendezvous";

/** How long a retirement marker holds off an older client's respawn. */
export const RETIRED_HOLD_MS = 30_000;
const HELLO_TIMEOUT_MS = 3000;
const LOG_ROTATE_BYTES = 8 * 1024 * 1024;
/** Supervisor starts one `connectOrSpawn` may make before it gives up. */
export const MAX_SPAWNS = 3;
const RETRY_BACKOFF_MS = 100;
const RETRY_BACKOFF_MAX_MS = 1000;

/** The last non-empty line of the supervisor log: a failed start's reason. */
function lastLogLine(file: string): string {
  try {
    const lines = fs.readFileSync(file, "utf8").slice(-4096).split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
    return lines.length > 0 ? lines[lines.length - 1].replace(/^\S+ \d+ /, "").slice(0, 300) : "";
  } catch {
    return "";
  }
}

export interface ConnectOptions {
  /** Absolute path of `dist/supervisor.js`. */
  supervisorJs: string;
  /** This extension's version, sent in `hello`. */
  clientVersion: string;
  /** The runtime that runs the supervisor. Default `process.execPath`: VS Code's
   *  own Electron, run as Node through `ELECTRON_RUN_AS_NODE=1`. */
  execPath?: string;
  /** The supervisor's environment and the runtime-dir rule's input. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  proto?: number;
  supportedProtos?: readonly number[];
  /** Give up connecting after this long. Default 15 s. */
  timeoutMs?: number;
  hooks?: {
    onLocked?: () => void;
    onSpawn?: (pid: number | undefined) => void;
    /** The spawn lock was broken because its holder is dead. */
    onBreak?: (line: string) => void;
    /** A refused socket file was unlinked before spawning. */
    onStaleSocket?: () => void;
  };
}

export type SessionEvent = SupervisorEvent["ev"] | "lost";

export interface SupervisorSession {
  /** The supervisor's protocol and build version, from its `hello`. */
  readonly proto: number;
  readonly version: string;
  /** Resolves with the `ready` that answers this request; rejects with
   *  `SupervisorRequestError` carrying the supervisor's `error` reason. */
  ensure(setup: ManagedSetup, mode?: EnsureMode): Promise<ReadyEvent>;
  /** Stops the servers; the supervisor stays up while windows are connected. */
  stop(): Promise<DownEvent>;
  status(): Promise<StatusEvent>;
  /** The last `down` or `error` the supervisor sent, cleared by the next
   *  `ready`. What a window shows instead of retrying (E5). */
  readonly lastProblem: { ev: "down" | "error"; reason: string } | undefined;
  /** Every event the supervisor sends, plus `lost` when the connection drops. Returns an unsubscribe. */
  on(ev: SessionEvent, fn: (msg: SupervisorEvent | { ev: "lost" }) => void): () => void;
  close(): void;
}

export class SupervisorVersionError extends Error {
  constructor(readonly supervisorProto: number) {
    super(`the model server is run by a newer Column 80 (protocol ${supervisorProto}): update Column 80 in your other editor`);
    this.name = "SupervisorVersionError";
  }
}

/** E4: an older window found a fresh retirement marker and no newer supervisor came up. */
export class SupervisorUpdatedError extends Error {
  constructor(readonly newerProto: number) {
    super("Column 80 was updated in another editor; reload this window");
    this.name = "SupervisorUpdatedError";
  }
}

/** E6: the running supervisor serves another store dir. */
export class SupervisorStoreMismatchError extends Error {
  constructor(readonly storeDir: string) {
    super(`store-mismatch: the model server in use serves another store than ${storeDir}`);
    this.name = "SupervisorStoreMismatchError";
  }
}

export class SupervisorRequestError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "SupervisorRequestError";
  }
}

type Pending = { resolve: (m: SupervisorEvent) => void; reject: (e: Error) => void };

class Session implements SupervisorSession {
  proto = 0;
  version = "";
  lastProblem: { ev: "down" | "error"; reason: string } | undefined;
  private next = 1;
  /** Set by close(): nothing more is delivered, and no `lost` follows. */
  private closed = false;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<(m: SupervisorEvent | { ev: "lost" }) => void>>();

  constructor(private readonly sock: net.Socket) {
    sock.setEncoding("utf8");
    const read = lineReader(
      (raw) => this.onMessage(raw),
      () => sock.destroy(),
    );
    sock.on("data", (d: string) => {
      if (!this.closed) {
        read(d);
      }
    });
    sock.on("error", () => undefined);
    sock.on("close", () => {
      if (this.closed) {
        return;
      }
      for (const p of this.pending.values()) {
        p.reject(new Error("the model-server supervisor connection was lost"));
      }
      this.pending.clear();
      this.emit({ ev: "lost" });
    });
  }

  private onMessage(raw: unknown): void {
    if (this.closed || raw === null || typeof raw !== "object" || typeof (raw as { ev?: unknown }).ev !== "string") {
      return;
    }
    const msg = raw as SupervisorEvent;
    if (msg.ev === "down" || msg.ev === "error") {
      this.lastProblem = { ev: msg.ev, reason: msg.reason };
    } else if (msg.ev === "ready") {
      this.lastProblem = undefined;
    }
    const id = (msg as { id?: unknown }).id;
    if (typeof id === "number" && this.pending.has(id)) {
      const p = this.pending.get(id) as Pending;
      this.pending.delete(id);
      if (msg.ev === "error") {
        p.reject(new SupervisorRequestError(msg.reason));
      } else {
        p.resolve(msg);
      }
    }
    this.emit(msg);
  }

  private emit(msg: SupervisorEvent | { ev: "lost" }): void {
    for (const fn of this.listeners.get(msg.ev) ?? []) {
      fn(msg);
    }
  }

  call<T extends SupervisorEvent>(msg: Record<string, unknown>): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      if (this.sock.destroyed) {
        return reject(new Error("the model-server supervisor connection is closed"));
      }
      this.pending.set(id, { resolve: resolve as (m: SupervisorEvent) => void, reject });
      this.sock.write(JSON.stringify({ ...msg, id }) + "\n");
    });
  }

  ensure(setup: ManagedSetup, mode: EnsureMode = "attach"): Promise<ReadyEvent> {
    return this.call<ReadyEvent>({ op: "ensure", mode, setup: { rowId: setup.rowId, autocomplete: setup.autocomplete } });
  }

  stop(): Promise<DownEvent> {
    return this.call<DownEvent>({ op: "stop" });
  }

  status(): Promise<StatusEvent> {
    return this.call<StatusEvent>({ op: "status" });
  }

  on(ev: SessionEvent, fn: (m: SupervisorEvent | { ev: "lost" }) => void): () => void {
    let set = this.listeners.get(ev);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(ev, set);
    }
    set.add(fn);
    return () => set?.delete(fn);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const p of this.pending.values()) {
      p.reject(new Error("the model-server supervisor session was closed"));
    }
    this.pending.clear();
    this.listeners.clear();
    this.sock.removeAllListeners();
    this.sock.on("error", () => undefined);
    this.sock.destroy();
  }
}

function retiredFor(file: string): number {
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf8")) as { proto?: unknown; at?: unknown };
    if (typeof m.proto === "number" && typeof m.at === "number" && Date.now() - m.at < RETIRED_HOLD_MS) {
      return m.proto;
    }
  } catch {
    // no marker
  }
  return 0;
}

function rotateLog(file: string): void {
  try {
    if (fs.statSync(file).size > LOG_ROTATE_BYTES) {
      fs.renameSync(file, `${file}.1`);
    }
  } catch {
    // no log yet
  }
}

/** Says hello on `sock`: the session to use, "retry" when this supervisor is
 *  retiring or did not answer, or a throw when it is newer than this build supports. */
async function handshake(sock: net.Socket, opts: ConnectOptions, storeDir: string): Promise<Session | "retry"> {
  const s = new Session(sock);
  const proto = opts.proto ?? PROTO;
  const supported = opts.supportedProtos ?? SUPPORTED_PROTOS;
  let timer: NodeJS.Timeout | undefined;
  let mismatch = false;
  const hello = await Promise.race([
    s.call<HelloEvent>({ op: "hello", proto, client: opts.clientVersion, store: storeDir }).catch((err: Error) => {
      mismatch = err instanceof SupervisorRequestError && err.reason === "store-mismatch";
      return null;
    }),
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), HELLO_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (mismatch) {
    s.close();
    throw new SupervisorStoreMismatchError(storeDir);
  }
  if (hello === null || hello.retiring === true || hello.proto < proto) {
    s.close();
    return "retry";
  }
  if (hello.proto > proto && !supported.includes(hello.proto)) {
    s.close();
    throw new SupervisorVersionError(hello.proto);
  }
  s.proto = hello.proto;
  s.version = hello.version;
  return s;
}

/** A session with the per-user supervisor, starting one when none answers.
 *  The spawn is serialised by store.ts `withFileLock` on `spawn.lock` (C10:
 *  a lock is broken only when its holder is dead). Inside the lock a stale
 *  socket file is unlinked only after a connect to it was REFUSED; any other
 *  failure (EAGAIN, EACCES) counts as a live or unreachable supervisor. */
export async function connectOrSpawn(opts: ConnectOptions): Promise<SupervisorSession> {
  const env = opts.env ?? process.env;
  const proto = opts.proto ?? PROTO;
  const P = rendezvousPaths(defaultRuntimeDir(env));
  const storeDir = defaultStoreDir(env, process.platform, os.homedir());
  ensureRuntimeDir(P.dir);
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000);
  const unreachable = (why?: string): Error => new Error(`could not reach the model server's supervisor at ${P.sock}${why !== undefined ? `: ${why}` : ""}`);
  let spawnFailure: string | undefined;
  let heldBy = 0;
  let spawns = 0;
  let backoff = RETRY_BACKOFF_MS;
  while (Date.now() < deadline) {
    const got = await tryConnect(P.sock);
    if ("sock" in got) {
      const s = await handshake(got.sock, opts, storeDir);
      if (s !== "retry") {
        return s;
      }
      await sleep(50 + Math.random() * 50);
      continue;
    }
    const newer = retiredFor(P.retired);
    if (newer > proto) {
      // A newer window retired the last supervisor and is starting its own:
      // never start an older one in its place (E4).
      heldBy = newer;
      await sleep(100);
      continue;
    }
    let outcome: "connect" | "retry" | "wait" | "give-up";
    try {
      outcome = await withFileLock(
        P.lock,
        {
          label: "spawn",
          what: "starting the model server",
          waitMs: Math.max(0, deadline - Date.now()),
          log: (l) => {
            if (/broke a stale/.test(l)) {
              opts.hooks?.onBreak?.(l);
            }
          },
        },
        async (): Promise<"connect" | "retry" | "wait" | "give-up"> => {
          opts.hooks?.onLocked?.();
          if (retiredFor(P.retired) > proto) {
            return "wait";
          }
          const again = await tryConnect(P.sock);
          if ("sock" in again) {
            again.sock.destroy();
            return "connect";
          }
          // ECONNREFUSED proves the socket file stale. ENOENT with something
          // still at the path (a dangling symlink, a plain file) is stale too:
          // a supervisor could never listen through it.
          const inTheWay = again.code === "ENOENT" && fs.lstatSync(P.sock, { throwIfNoEntry: false }) !== undefined;
          if ((again.code === "ECONNREFUSED" || inTheWay) && process.platform !== "win32") {
            try {
              fs.unlinkSync(P.sock);
              opts.hooks?.onStaleSocket?.();
            } catch {
              // gone already
            }
          } else if (again.code !== "ENOENT") {
            // EAGAIN (a full backlog), EACCES, ...: something is there. Never unlink, never spawn beside it.
            return "wait";
          }
          if (spawns >= MAX_SPAWNS) {
            return "give-up";
          }
          spawns++;
          rotateLog(P.log);
          const fd = fs.openSync(P.log, "a", 0o600);
          let exited: number | null | undefined;
          let child;
          try {
            child = spawn(opts.execPath ?? process.execPath, [opts.supervisorJs], {
              detached: true,
              stdio: ["ignore", fd, fd],
              cwd: P.dir,
              env: { ...supervisorEnv(env), ELECTRON_RUN_AS_NODE: "1" },
              windowsHide: true,
            });
          } finally {
            fs.closeSync(fd);
          }
          child.on("error", (err) => {
            spawnFailure = err.message;
            exited = -1;
          });
          child.on("exit", (code) => {
            exited = code;
          });
          child.unref();
          opts.hooks?.onSpawn?.(child.pid);
          while (Date.now() < deadline && exited === undefined) {
            await sleep(25);
            const s2 = await tryConnect(P.sock);
            if ("sock" in s2) {
              s2.sock.destroy();
              return "connect";
            }
          }
          // -1: the spawn itself failed and the error handler named why.
          if (exited !== undefined && exited !== 0 && exited !== -1) {
            const tail = lastLogLine(P.log);
            spawnFailure = `the supervisor exited with code ${exited}${tail !== "" ? `: ${tail}` : ` (see ${P.log})`}`;
          }
          return "retry";
        },
      );
    } catch (err) {
      if (err instanceof LockHeldError) {
        throw unreachable("another window held the spawn lock until the deadline");
      }
      throw err;
    }
    if (outcome === "give-up") {
      throw unreachable(spawnFailure ?? `${MAX_SPAWNS} supervisor starts never answered`);
    }
    if (outcome === "wait") {
      await sleep(50 + Math.random() * 50);
    } else if (outcome === "retry") {
      // A start that did not answer: back off, 100 ms doubling to 1 s.
      await sleep(backoff);
      backoff = Math.min(backoff * 2, RETRY_BACKOFF_MAX_MS);
    }
  }
  if (heldBy > 0) {
    throw new SupervisorUpdatedError(heldBy);
  }
  throw unreachable(spawnFailure);
}

/** No supervisor answers: `connectExisting` starts none. */
export class NoSupervisorError extends Error {
  constructor(why: string) {
    super(`no model server supervisor is running (${why})`);
    this.name = "NoSupervisorError";
  }
}

/** A session with a supervisor that is ALREADY running, or `NoSupervisorError`.
 *  Never spawns, never takes the spawn lock, never creates the runtime dir and
 *  never unlinks a socket (session-v97 M2c loop 3): for a window re-adopting a
 *  supervisor after `lost`, and for a journal rollback, neither of which may
 *  start one (Invariant 3, E5). A retiring supervisor is retried until the
 *  deadline (default 3 s). */
export async function connectExisting(opts: ConnectOptions): Promise<SupervisorSession> {
  const env = opts.env ?? process.env;
  const P = rendezvousPaths(defaultRuntimeDir(env));
  const storeDir = defaultStoreDir(env, process.platform, os.homedir());
  if (fs.lstatSync(P.dir, { throwIfNoEntry: false }) === undefined) {
    throw new NoSupervisorError(`${P.dir} does not exist`);
  }
  // The same ownership and mode checks a spawn makes; the dir exists, so
  // nothing is created.
  ensureRuntimeDir(P.dir);
  const deadline = Date.now() + (opts.timeoutMs ?? 3_000);
  let why = "nothing answered";
  while (Date.now() < deadline) {
    const got = await tryConnect(P.sock);
    if (!("sock" in got)) {
      throw new NoSupervisorError(`${P.sock}: ${got.code ?? "unreachable"}`);
    }
    const s = await handshake(got.sock, opts, storeDir);
    if (s !== "retry") {
      return s;
    }
    why = "the supervisor is retiring";
    await sleep(50 + Math.random() * 50);
  }
  throw new NoSupervisorError(why);
}
