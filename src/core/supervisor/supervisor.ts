/**
 * The per-user model-server supervisor (session-v97 M2b; design and S1-S9 from
 * spikes/lifecycle). One supervisor per user per machine owns the managed
 * llama-server processes as ordinary children, so it sees them exit and needs
 * no pid file to stop them.
 *
 * - The listen on the rendezvous socket is the single-instance mutex.
 * - A window's lease is its open connection: the kernel closes a dead window's
 *   socket, `kill -9` included. With no window connected for `idleMs` the
 *   servers are stopped while still listening, then the socket is closed and
 *   the process exits in one synchronous step, so a window arriving at the
 *   deadline queues a fresh start behind the stop (S9).
 * - Every start, switch, stop, crash recovery and orphan reap runs through one
 *   promise queue, and a stop has finished (every child has exited) before the
 *   next start: never two generation servers alive (S7, S8).
 * - With autocomplete the FIM server starts first and is ready before the
 *   generation server launches, because the generator sizes itself to the VRAM
 *   free when it starts (launch.ts `launchOrder`).
 * - A crash restarts the same setup at most twice in 60 s; the next crash is
 *   `down` "crashed repeatedly" and nothing restarts until the next `ensure`.
 * - A server is launched with `COLUMN80_LAUNCH_TOKEN=<random>` in its
 *   environment and recorded in `server.json`; a supervisor that boots after a
 *   `kill -9`'d one kills a recorded pid only if `/proc/<pid>/environ` still
 *   carries that token (pid-reuse guard, Linux).
 * - Every decision writes a `[runtime]` line to stdout (the runtime dir's
 *   `supervisor.log`, wired by the spawning window) and relays it to every
 *   connected window as `{ev:"log", line}`.
 */
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import type { CatalogueRow } from "../catalogue";
import type { LaunchSpec } from "../launch";
import { signalChild } from "../signalChild";
import { lineReader, parseSetup, sameSetup } from "./protocol";
import type { DownEvent, EnsureMode, RequestId, ManagedSetup, ReadyEvent, StatusEvent, SupervisorEvent } from "./protocol";
import { freePort, pidAlive, rendezvousPaths, sleep, supervisorEnv } from "./rendezvous";
import { resolvePlan } from "./resolve";
import type { Plan } from "./resolve";

export interface SupervisorConfig {
  dir: string;
  storeDir: string;
  platformKey: string;
  rows: readonly CatalogueRow[];
  idleMs: number;
  readyTimeoutMs: number;
  proto: number;
  version: string;
  testServer?: string;
  /** COLUMN80_SUPERVISOR_TEST=1 in a non-release build (main.ts). */
  testHooks?: boolean;
}

/** Stay up this long after the last window leaves: covers Reload Window. */
export const IDLE_MS = 10 * 60 * 1000;
/** A cold 15 GB load from a slow disk; the window shows "loading" meanwhile. */
export const READY_TIMEOUT_MS = 10 * 60 * 1000;
/** SIGTERM, then SIGKILL after this long: a server releasing VRAM takes a moment. */
export const STOP_GRACE_MS = 5000;
export const MAX_RESTARTS = 2;
export const RESTART_WINDOW_MS = 60_000;
export const CRASHED_REPEATEDLY = "crashed repeatedly";
/** A window with more than this unread is dropped (its lease ends). */
export const MAX_UNREAD_BYTES = 1024 * 1024;

type Role = "fim" | "gen";

interface Child {
  role: Role;
  proc: ChildProcess;
  pid: number;
  port: number;
  token: string;
  /** The server binary, recorded so a later supervisor on Windows (no /proc)
   *  can tell this pid from a stranger that reused it. */
  exe: string;
  logFile: string;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  exited: Promise<void>;
}

interface ServerSet {
  setup: ManagedSetup;
  gen: number;
  children: Child[];
  state: "starting" | "ready" | "stopping";
  /** Resolves when the first child of the set exits: wakes a waiting start. */
  anyExit: Promise<void>;
  markExit: () => void;
}

function lastLine(file: string): string {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 4096);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString("utf8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
      return lines.length > 0 ? lines[lines.length - 1].slice(0, 300) : "";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function exitText(c: Child): string {
  const how = c.exit === undefined ? "unknown" : c.exit.code !== null ? `code ${c.exit.code}` : `signal ${c.exit.signal}`;
  const tail = lastLine(c.logFile);
  return `${c.role} server exited (${how})${tail === "" ? "" : `: ${tail}`}`;
}

/** `/health` answers 200 `{"status":"ok"}` (never `/v1/models`: it answers while loading). */
/** How long one /health call may take before it counts as not healthy. */
const HEALTH_CALL_MS = 2000;

/** Always settles: a response that ends early (`aborted`, `close` or `error`
 *  before `end`), a socket error and the per-call timeout all count as not
 *  healthy, so a server dying mid-answer can never hang the queue. */
function healthOk(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let req: http.ClientRequest | undefined;
    const done = (ok: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (!ok) {
        req?.destroy();
      }
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), HEALTH_CALL_MS);
    req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 1000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => {
        body += d;
      });
      res.on("end", () => {
        if (res.statusCode !== 200) {
          return done(false);
        }
        try {
          done((JSON.parse(body) as { status?: unknown }).status === "ok");
        } catch {
          done(false);
        }
      });
      res.on("aborted", () => done(false));
      res.on("error", () => done(false));
      res.on("close", () => done(false)); // after `end` this is a no-op
    });
    req.on("error", () => done(false));
    req.on("timeout", () => done(false));
    req.on("close", () => setImmediate(() => done(false)));
  });
}

/** Whether `pid` still carries `token` in its environment (Linux `/proc`). */
function carriesToken(pid: number, token: string): boolean {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`COLUMN80_LAUNCH_TOKEN=${token}`);
  } catch {
    return false;
  }
}

/** Windows has no readable environment of another process, so a recorded
 *  server is recognised by its image path instead: the exact binary from the
 *  store that the dead supervisor launched. A reused pid running anything else
 *  does not match. Undefined when the path cannot be read. */
function runsExe(pid: number, exe: string): boolean | undefined {
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).Path`],
      { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out !== "" && path.resolve(out).toLowerCase() === path.resolve(exe).toLowerCase();
  } catch {
    return undefined;
  }
}

/** Whether a recorded pid is still the server it was recorded as. */
function isRecordedServer(pid: number, token: string, exe: unknown): boolean {
  if (process.platform === "win32") {
    return typeof exe === "string" && exe !== "" && runsExe(pid, exe) === true;
  }
  return carriesToken(pid, token);
}

function gone(pid: number): boolean {
  if (!pidAlive(pid)) {
    return true;
  }
  try {
    // A zombie waits for its new parent to reap it; it holds no VRAM.
    return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0] === "Z";
  } catch {
    return process.platform === "linux";
  }
}

export function runSupervisor(cfg: SupervisorConfig): void {
  const P = rendezvousPaths(cfg.dir);
  const clients = new Set<net.Socket>();
  let current: ServerSet | null = null;
  let gen = 0;
  let queue: Promise<unknown> = Promise.resolve();
  let idleTimer: NodeJS.Timeout | undefined;
  let retiring = false;
  let restarts: number[] = [];
  /** Nothing runs because the last attempt failed or crashed (status "down"),
   *  as opposed to nothing asked for or a deliberate stop ("idle"). */
  let failed = false;
  /** An orphan that outlived SIGKILL plus the grace: nothing starts beside it. */
  let stuck: Array<{ pid: number; token: string }> = [];
  /** Still the orphan we launched: alive, not a zombie, and carrying its token
   *  (a reused pid does not). Windows confirmed the binary just before the kill
   *  (`isRecordedServer`), and a pid is not reused within the grace that follows,
   *  so there alive is enough; asking PowerShell every 20 ms would cost more. */
  const stillOurs = (o: { pid: number; token: string }): boolean =>
    !gone(o.pid) && (process.platform === "win32" || carriesToken(o.pid, o.token));

  const send = (sock: net.Socket, msg: SupervisorEvent): void => {
    if (sock.destroyed || !sock.writable) {
      return;
    }
    // A window that stopped reading is dropped, not buffered without bound.
    if (sock.writableLength > MAX_UNREAD_BYTES) {
      sock.destroy();
      return;
    }
    sock.write(JSON.stringify(msg) + "\n");
  };
  const broadcast = (msg: SupervisorEvent, except?: net.Socket): void => {
    for (const c of clients) {
      if (c !== except) {
        send(c, msg);
      }
    }
  };
  /** The requester gets one copy carrying its id; everyone else the broadcast. */
  const answerAll = (msg: SupervisorEvent, to: { sock: net.Socket; id: RequestId | undefined } | undefined): void => {
    broadcast(msg, to?.sock);
    if (to !== undefined) {
      send(to.sock, { ...msg, id: to.id } as SupervisorEvent);
    }
  };
  const log = (line: string): void => {
    process.stdout.write(`${new Date().toISOString()} ${process.pid} ${line}\n`);
    broadcast({ ev: "log", line });
  };
  const enqueue = <T>(job: () => Promise<T>): Promise<T> => {
    const p = queue.then(job);
    queue = p.catch(() => undefined);
    return p;
  };

  const writeServerJson = (set: ServerSet): void => {
    const servers = set.children.map((c) => ({ role: c.role, pid: c.pid, port: c.port, token: c.token, exe: c.exe }));
    const tmp = `${P.serverJson}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ supervisorPid: process.pid, servers }), { mode: 0o600 });
    fs.renameSync(tmp, P.serverJson);
  };
  const removeServerJson = (): void => {
    try {
      fs.unlinkSync(P.serverJson);
    } catch {
      // none recorded
    }
  };

  const readyEvent = (set: ServerSet): ReadyEvent => {
    const g = set.children.find((c) => c.role === "gen") as Child;
    const f = set.children.find((c) => c.role === "fim");
    return {
      ev: "ready",
      genPort: g.port,
      genPid: g.pid,
      ...(f !== undefined ? { fimPort: f.port, fimPid: f.pid } : {}),
      setup: set.setup,
      gen: set.gen,
    };
  };

  const stopChild = (c: Child): Promise<void> => {
    if (c.exit === undefined) {
      signalChild(c.proc, "SIGTERM");
      const t = setTimeout(() => {
        if (c.exit === undefined) {
          log(`[runtime] ${c.role} server pid=${c.pid} ignored SIGTERM for ${STOP_GRACE_MS} ms: SIGKILL`);
          signalChild(c.proc, "SIGKILL");
        }
      }, STOP_GRACE_MS);
      return c.exited.finally(() => clearTimeout(t));
    }
    return c.exited;
  };

  /** Stops every child of `set` and waits until each has exited. */
  const stopSet = async (set: ServerSet, why: string): Promise<void> => {
    set.state = "stopping";
    log(`[runtime] stopping ${set.setup.rowId} gen=${set.gen}: ${why}`);
    await Promise.all(set.children.map(stopChild));
    if (current === set) {
      current = null;
    }
    removeServerJson();
    log(`[runtime] stopped ${set.setup.rowId} gen=${set.gen}`);
  };

  const spawnChild = async (set: ServerSet, role: Role, spec: LaunchSpec, port: number): Promise<Child> => {
    const token = randomBytes(12).toString("hex");
    const logFile = path.join(cfg.dir, `server-${role}.log`);
    const fd = fs.openSync(logFile, "w", 0o600);
    let proc: ChildProcess;
    try {
      proc = spawn(spec.exe, spec.args, {
        stdio: ["ignore", fd, fd],
        env: { ...supervisorEnv(process.env), ...spec.env, COLUMN80_LAUNCH_TOKEN: token },
        windowsHide: true,
      });
    } finally {
      fs.closeSync(fd);
    }
    await new Promise<void>((resolve, reject) => {
      proc.once("spawn", () => resolve());
      proc.once("error", (err) => reject(new Error(`could not start ${role} server ${spec.exe}: ${err.message}`)));
    });
    let markExited: () => void = () => undefined;
    const exited = new Promise<void>((r) => {
      markExited = r;
    });
    const child: Child = { role, proc, pid: proc.pid as number, port, token, exe: spec.exe, logFile, exited };
    proc.once("exit", (code, signal) => {
      child.exit = { code, signal };
      markExited();
      onChildExit(set, child);
    });
    return child;
  };

  /** Until `c` answers /health. Throws as soon as ANY child of the set has
   *  exited, so `ready` is never announced with a dead FIM or gen server. */
  const waitHealthy = async (set: ServerSet, c: Child, deadline: number): Promise<void> => {
    for (;;) {
      const dead = set.children.find((x) => x.exit !== undefined);
      if (dead !== undefined) {
        throw new Error(`${exitText(dead)} before ${dead === c ? "it was" : `the ${c.role} server was`} ready`);
      }
      if (Date.now() > deadline) {
        throw new Error(`the ${c.role} server did not become ready in ${Math.round(cfg.readyTimeoutMs / 1000)} s`);
      }
      // A child exit wakes this at once instead of waiting out a health call.
      const healthy = await Promise.race([healthOk(c.port), set.anyExit.then(() => false)]);
      if (healthy && set.children.every((x) => x.exit === undefined)) {
        return;
      }
      if (!healthy) {
        await Promise.race([sleep(100), set.anyExit]);
      }
    }
  };

  /** Starts `plan` as a new generation. On failure every child it started has
   *  exited before this throws. Call only inside the queue with nothing running. */
  const startSet = async (
    setup: ManagedSetup,
    plan: Extract<Plan, { ok: true }>,
    to?: { sock: net.Socket; id: RequestId | undefined },
  ): Promise<ServerSet> => {
    let markExit: () => void = () => undefined;
    const anyExit = new Promise<void>((r) => {
      markExit = r;
    });
    const set: ServerSet = { setup, gen: ++gen, children: [], state: "starting", anyExit, markExit };
    current = set;
    broadcast({ ev: "starting", setup, gen: set.gen });
    log(`[runtime] starting ${setup.rowId} autocomplete=${setup.autocomplete} gen=${set.gen}`);
    try {
      for (const planned of plan.servers) {
        if (retiring) {
          throw new Error("the supervisor is retiring for a newer Column 80");
        }
        const port = await freePort();
        const spec = planned.build(port);
        const child = await spawnChild(set, planned.role, spec, port);
        set.children.push(child);
        writeServerJson(set);
        log(`[runtime] ${planned.role} server pid=${child.pid} port=${port}: ${spec.exe} ${spec.args.join(" ")}`);
        await waitHealthy(set, child, Date.now() + cfg.readyTimeoutMs);
        log(`[runtime] ${planned.role} server ready pid=${child.pid} port=${port}`);
      }
      // Every child alive at the instant ready is announced.
      const dead = set.children.find((x) => x.exit !== undefined);
      if (dead !== undefined) {
        throw new Error(`${exitText(dead)} before the set was ready`);
      }
    } catch (err) {
      log(`[runtime] start failed ${setup.rowId} gen=${set.gen}: ${(err as Error).message}`);
      await stopSet(set, "start failed");
      throw err;
    }
    set.state = "ready";
    failed = false;
    const ready = readyEvent(set);
    answerAll(ready, to);
    log(`[runtime] ready ${setup.rowId} gen=${set.gen} genPort=${ready.genPort}${ready.fimPort !== undefined ? ` fimPort=${ready.fimPort}` : ""}`);
    return set;
  };

  const plan = (setup: ManagedSetup): Promise<Plan> =>
    resolvePlan(setup, { rows: cfg.rows, storeDir: cfg.storeDir, platformKey: cfg.platformKey, testServer: cfg.testServer }).catch(
      (err: Error): Plan => ({ ok: false, reason: `cannot resolve ${setup.rowId}: ${err.message}` }),
    );

  /** After a crash: stop what is left of the set, then ONE restart attempt
   *  while the budget allows (at most MAX_RESTARTS in RESTART_WINDOW_MS across
   *  crashes). A restart that fails to load is `down` and is not retried (E3). */
  const recover = async (set: ServerSet, reason: string): Promise<void> => {
    if (current !== set) {
      return;
    }
    await stopSet(set, reason);
    if (retiring) {
      return;
    }
    const now = Date.now();
    restarts = restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (restarts.length >= MAX_RESTARTS) {
      log(`[runtime] ${set.setup.rowId} ${CRASHED_REPEATEDLY} (${restarts.length} restarts in ${RESTART_WINDOW_MS / 1000} s): no automatic restart until the next ensure`);
      failed = true;
      broadcast({ ev: "down", reason: CRASHED_REPEATEDLY, gen: set.gen });
      return;
    }
    const p = await plan(set.setup);
    if (!p.ok) {
      log(`[runtime] cannot restart ${set.setup.rowId}: ${p.reason}`);
      failed = true;
      broadcast({ ev: "error", reason: p.reason });
      return;
    }
    restarts.push(now);
    log(`[runtime] restart ${restarts.length} of ${MAX_RESTARTS} for ${set.setup.rowId}`);
    try {
      await startSet(set.setup, p);
    } catch (err) {
      failed = true;
      broadcast({ ev: "down", reason: (err as Error).message });
    }
  };

  const onChildExit = (set: ServerSet, c: Child): void => {
    log(`[runtime] ${c.role} server pid=${c.pid} exited code=${c.exit?.code} signal=${c.exit?.signal} state=${set.state}`);
    // starting: this wakes waitHealthy, which throws. stopping: expected.
    set.markExit();
    if (set.state !== "ready" || current !== set) {
      return;
    }
    set.state = "stopping";
    const reason = exitText(c);
    broadcast({ ev: "down", reason, gen: set.gen });
    enqueue(() => recover(set, reason)).catch((err: Error) => {
      log(`[runtime] recovery failed: ${err.message}`);
      broadcast({ ev: "down", reason: err.message });
    });
  };

  const ensure = (sock: net.Socket, setup: ManagedSetup, mode: EnsureMode, id: RequestId | undefined): Promise<void> =>
    enqueue(async () => {
      if (retiring) {
        send(sock, { ev: "error", reason: "the supervisor is retiring for a newer Column 80; reconnect", id });
        return;
      }
      if (current !== null && current.state === "ready" && (mode === "attach" || sameSetup(current.setup, setup))) {
        send(sock, { ...readyEvent(current), id });
        return;
      }
      if (stuck.length > 0) {
        stuck = stuck.filter(stillOurs);
        if (stuck.length > 0) {
          send(sock, { ev: "error", reason: `previous model server (pid ${stuck[0].pid}) is still exiting`, id });
          return;
        }
        log("[runtime] every previous model server has exited");
        removeServerJson();
      }
      const p = await plan(setup);
      if (retiring) {
        send(sock, { ev: "error", reason: "the supervisor is retiring for a newer Column 80; reconnect", id });
        return;
      }
      if (!p.ok) {
        // Resolved before anything running is stopped: a switch to a row whose
        // files are gone leaves the working server alone.
        log(`[runtime] refused ${setup.rowId}: ${p.reason}`);
        send(sock, { ev: "error", reason: p.reason, id });
        return;
      }
      if (current !== null) {
        await stopSet(current, `switch to ${setup.rowId} autocomplete=${setup.autocomplete}`);
      }
      if (retiring) {
        send(sock, { ev: "error", reason: "the supervisor is retiring for a newer Column 80; reconnect", id });
        return;
      }
      // An explicit ensure re-arms automatic restarts.
      restarts = [];
      try {
        await startSet(setup, p, { sock, id });
      } catch (err) {
        failed = true;
        answerAll({ ev: "error", reason: (err as Error).message }, { sock, id });
      }
    });

  const stopOp = (sock: net.Socket, id: RequestId | undefined): Promise<void> =>
    enqueue(async () => {
      restarts = [];
      failed = false;
      const down: DownEvent = { ev: "down", reason: "stopped" };
      if (current !== null) {
        const set = current;
        await stopSet(set, "a window asked to stop");
        down.gen = set.gen;
        for (const c of clients) {
          if (c !== sock) {
            send(c, down);
          }
        }
      }
      send(sock, { ...down, id });
    });

  const status = (id: RequestId | undefined): StatusEvent => {
    const s: StatusEvent = {
      ev: "status",
      proto: cfg.proto,
      version: cfg.version,
      pid: process.pid,
      clients: clients.size,
      state: current === null ? (failed ? "down" : "idle") : current.state === "stopping" ? "down" : current.state,
      gen,
      id,
    };
    if (current !== null) {
      s.setup = current.setup;
      for (const c of current.children) {
        if (c.role === "gen") {
          s.genPort = c.port;
          s.genPid = c.pid;
        } else {
          s.fimPort = c.port;
          s.fimPid = c.pid;
        }
      }
    }
    return s;
  };

  /** Synchronous from here to exit: no connection is accepted in between. */
  const exitNow = (why: string): never => {
    server.close();
    try {
      fs.unlinkSync(P.supJson);
    } catch {
      // gone
    }
    log(`[runtime] supervisor exit: ${why}`);
    process.exit(0);
  };

  const stopCurrent = async (why: string): Promise<void> => {
    if (current !== null) {
      await stopSet(current, why);
    }
  };

  const retire = (forProto: number): void => {
    if (retiring) {
      return;
    }
    retiring = true;
    clearTimeout(idleTimer);
    log(`[runtime] a window speaks protocol ${forProto} (this supervisor: ${cfg.proto}): retiring after stopping the servers`);
    try {
      fs.writeFileSync(P.retired, JSON.stringify({ proto: forProto, at: Date.now() }), { mode: 0o600 });
    } catch {
      // the marker only damps a respawn race
    }
    void enqueue(() => stopCurrent("retiring for a newer protocol")).catch(() => undefined).then(() => {
      for (const c of clients) {
        send(c, { ev: "down", reason: `retired for a newer Column 80 (protocol ${forProto})` });
      }
      exitNow("retired");
    });
  };

  const armIdle = (): void => {
    clearTimeout(idleTimer);
    if (clients.size > 0 || retiring) {
      return;
    }
    idleTimer = setTimeout(() => {
      // Stop while still listening: a window arriving now queues a fresh start
      // behind this stop, so an old and a new server never hold VRAM at once.
      // The job re-checks inside the queue: a window that arrived while an
      // earlier job ran (a switch) keeps its server.
      enqueue(async () => {
        if (clients.size > 0 || retiring) {
          return;
        }
        log(`[runtime] no window for ${cfg.idleMs} ms: stopping`);
        await stopCurrent("idle");
        if (clients.size > 0 || retiring) {
          log("[runtime] idle exit cancelled: a window arrived");
          return;
        }
        exitNow("idle");
      }).catch((err: Error) => log(`[runtime] idle stop failed: ${err.message}`));
    }, cfg.idleMs);
  };

  const onMessage = (sock: net.Socket, raw: unknown): void => {
    if (raw === null || typeof raw !== "object") {
      return;
    }
    const msg = raw as { op?: unknown; id?: unknown; proto?: unknown; client?: unknown; store?: unknown; mode?: unknown; setup?: unknown };
    // E2: any number or short string a window sends as `id` is echoed as-is.
    const id = (typeof msg.id === "number" && Number.isFinite(msg.id)) || (typeof msg.id === "string" && msg.id.length <= 100) ? msg.id : undefined;
    switch (msg.op) {
      case "hello": {
        const proto = typeof msg.proto === "number" ? msg.proto : 0;
        // E6: one supervisor serves one store. A window resolving another store
        // keeps to its own guide path; it never gets a second supervisor, and
        // the path it names is compared, never used.
        if (typeof msg.store === "string" && path.resolve(msg.store) !== path.resolve(cfg.storeDir)) {
          send(sock, { ev: "error", reason: "store-mismatch", id });
          log(`[runtime] hello from client ${String(msg.client ?? "?").slice(0, 40)}: store-mismatch (it uses another store dir)`);
          return;
        }
        // The answer first: a window reads `hello` as the first line after its own.
        send(sock, { ev: "hello", proto: cfg.proto, version: cfg.version, ...(retiring || proto > cfg.proto ? { retiring: true } : {}), id });
        log(`[runtime] hello from client ${String(msg.client ?? "?").slice(0, 40)} protocol ${proto}`);
        if (proto > cfg.proto) {
          retire(proto);
        }
        return;
      }
      case "ensure": {
        const setup = parseSetup(msg.setup);
        if (setup === undefined || (msg.mode !== "attach" && msg.mode !== "switch")) {
          send(sock, { ev: "error", reason: "bad ensure: needs mode attach|switch and setup {rowId, autocomplete}", id });
          return;
        }
        ensure(sock, setup, msg.mode, id).catch((err: Error) => {
          log(`[runtime] ensure failed: ${err.message}`);
          send(sock, { ev: "error", reason: err.message, id });
        });
        return;
      }
      case "stop":
        stopOp(sock, id).catch((err: Error) => send(sock, { ev: "error", reason: err.message, id }));
        return;
      case "status":
        send(sock, status(id));
        return;
      default:
        send(sock, { ev: "error", reason: `unknown op ${JSON.stringify(msg.op)}`, id });
    }
  };

  const server = net.createServer((sock) => {
    clients.add(sock);
    clearTimeout(idleTimer);
    sock.setEncoding("utf8");
    const read = lineReader(
      (m) => onMessage(sock, m),
      () => sock.destroy(),
    );
    sock.on("data", (d: string) => read(d));
    const left = (): void => {
      if (clients.delete(sock)) {
        armIdle();
      }
    };
    sock.on("close", left);
    sock.on("error", left);
  });

  /** A previous supervisor killed with -9 leaves its servers running. Kill a
   *  recorded pid only while it still carries its launch token. */
  const reapOrphans = async (): Promise<void> => {
    let prev: { servers?: Array<{ role?: unknown; pid?: unknown; token?: unknown; exe?: unknown }> };
    try {
      prev = JSON.parse(fs.readFileSync(P.serverJson, "utf8")) as typeof prev;
    } catch {
      return;
    }
    for (const s of prev.servers ?? []) {
      if (typeof s.pid !== "number" || typeof s.token !== "string" || !pidAlive(s.pid)) {
        continue;
      }
      if (process.platform !== "linux" && process.platform !== "win32") {
        log(`[runtime] orphan check for pid=${s.pid} is Linux and Windows only: left alone`);
        continue;
      }
      if (!isRecordedServer(s.pid, s.token, s.exe)) {
        log(`[runtime] orphan pid=${s.pid} is not the server recorded there (${process.platform === "win32" ? "another binary" : "no launch token"}): not ours, left alone`);
        continue;
      }
      try {
        process.kill(s.pid, "SIGKILL");
      } catch {
        // exited meanwhile
      }
      const orphan = { pid: s.pid, token: s.token };
      const until = Date.now() + STOP_GRACE_MS;
      while (stillOurs(orphan) && Date.now() < until) {
        await sleep(20);
      }
      if (stillOurs(orphan)) {
        // Keep server.json: the next supervisor must still find it.
        stuck.push(orphan);
        log(`[runtime] orphan ${String(s.role)} server pid=${s.pid} survived SIGKILL for ${STOP_GRACE_MS} ms: no server starts until it exits`);
        continue;
      }
      log(`[runtime] reaped orphan ${String(s.role)} server pid=${s.pid}`);
    }
    if (stuck.length === 0) {
      removeServerJson();
    }
  };

  const killChildrenNow = (): void => {
    for (const c of current?.children ?? []) {
      if (c.exit === undefined) {
        signalChild(c.proc, "SIGKILL");
      }
    }
  };

  process.on("SIGTERM", () => {
    void enqueue(() => stopCurrent("SIGTERM")).catch(() => undefined).then(() => exitNow("SIGTERM"));
  });
  process.on("SIGINT", () => {
    void enqueue(() => stopCurrent("SIGINT")).catch(() => undefined).then(() => exitNow("SIGINT"));
  });
  process.on("uncaughtException", (err) => {
    try {
      log(`[runtime] supervisor crashed: ${err.stack ?? err.message}`);
    } finally {
      killChildrenNow();
      process.exit(1);
    }
  });

  const main = async (): Promise<void> => {
    log(`[runtime] supervisor boot pid=${process.pid} protocol ${cfg.proto} version ${cfg.version} store ${cfg.storeDir} test-hooks ${cfg.testHooks === true ? "on" : "off"}`);
    // The supervisor never unlinks the socket: a stale file is removed by the
    // window that spawned it, under the spawn lock, and only after a refused
    // connect (supervisorClient.ts). A file in the way here means another
    // supervisor is, or just was, listening.
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        log("[runtime] lost the start race: listen EADDRINUSE");
        process.exit(0);
      }
      // Anything else is a real failure the spawning window reports.
      const why = `[runtime] cannot listen on ${P.sock}: ${err.code ?? ""} ${err.message}`;
      process.stderr.write(`${why}\n`);
      log(why);
      process.exit(1);
    });
    server.listen(P.sock, () => {
      log(`[runtime] listening ${P.sock}`);
      fs.writeFileSync(P.supJson, JSON.stringify({ pid: process.pid, proto: cfg.proto, version: cfg.version }), { mode: 0o600 });
      enqueue(reapOrphans).catch((err: Error) => log(`[runtime] orphan reap failed: ${err.message}`));
      armIdle();
    });
  };
  void main();
}
