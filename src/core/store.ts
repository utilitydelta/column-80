/**
 * The managed-runtime store (session-v97 M2, goal Invariant 3): one per-user,
 * content-addressed directory every editor on the machine shares.
 *
 *   <store>/objects/<sha256>            an artifact, immutable once renamed in
 *   <store>/objects/<sha256>.partial    a download in progress, the resume point
 *   <store>/runtimes/<sha256>/          an extracted runtime archive, one folder each
 *   <store>/manifest.json               which editor registered which catalogue row
 *   <store>/manifest.lock               O_EXCL lock around every manifest change
 *
 * Downloads are pinned (URL + size + sha256), verified before they get their
 * real name, and resumable with a Range request. Nothing here decides WHEN to
 * download: the caller's click does (Invariant 3); this module moves and checks
 * bytes and writes a `[store]` line for every download, verify, extract and
 * removal (Invariant 8). Node built-ins and the system `tar` only (Invariant 9).
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, readFileSync, readdirSync, realpathSync } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, stat, statfs, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FIM_ROW, LLAMA_CPP_RELEASE, llamaRuntimeArtifacts } from "./catalogue";
import type { Artifact } from "./catalogue";
import { HttpStatusError } from "./errorBound";
import { writeBody } from "./modelFile";

const GIB = 1024 * 1024 * 1024;
const SHA256_RE = /^[0-9a-f]{64}$/;
/** Progress at most this often, plus a final one. */
const PROGRESS_EVERY_MS = 250;
/** The window the ETA's rate is averaged over. */
const RATE_WINDOW_MS = 5000;
/** A lock older than this is stale whatever its pid says (spikes/lifecycle). */
const LOCK_WAIT_MS = 15_000;
/** A `.partial` nobody has written for this long is abandoned, and garbage
 *  collection may take it. A live download writes every few milliseconds. */
const PARTIAL_ABANDONED_MS = 60 * 60 * 1000;

type Env = Record<string, string | undefined>;

/** `COLUMN80_STORE_DIR` wins; else the per-user data dir for the OS: linux
 *  `$XDG_DATA_HOME` (or `~/.local/share`) + `column80/store`, darwin
 *  `~/Library/Application Support/column80/store`, win32
 *  `%LOCALAPPDATA%\column80\store`. Under Flatpak `$XDG_DATA_HOME` is the
 *  sandbox's, so the same rule gives the sandbox-visible path: a Flatpak editor
 *  does not share the store with a native one (known gap). Pure.
 *
 *  The one implementation (D3). The M2 contract's order is (env, platform, home);
 *  M1's callers, through machine.ts's re-export, pass (platform, env, home), so
 *  a string first argument is read as the platform. */
export function defaultStoreDir(env: Env, platform: string, home: string): string;
export function defaultStoreDir(platform: string, env: Env, home: string): string;
export function defaultStoreDir(a: Env | string, b: Env | string, home: string): string {
  const [env, platform] = typeof a === "string" ? [b as Env, a] : [a, b as string];
  const override = env.COLUMN80_STORE_DIR;
  if (override !== undefined && override !== "") {
    return override;
  }
  if (platform === "win32") {
    const base = env.LOCALAPPDATA && env.LOCALAPPDATA !== "" ? env.LOCALAPPDATA : path.win32.join(home, "AppData", "Local");
    return path.win32.join(base, "column80", "store");
  }
  if (platform === "darwin") {
    return path.posix.join(home, "Library", "Application Support", "column80", "store");
  }
  const xdg = env.XDG_DATA_HOME && env.XDG_DATA_HOME !== "" ? env.XDG_DATA_HOME : path.posix.join(home, ".local", "share");
  return path.posix.join(xdg, "column80", "store");
}

/** statfs at the nearest existing ancestor: the store dir usually does not exist
 *  before the first download, and the filesystem it will land on is the one that
 *  matters. Throws when no ancestor can be read. */
export async function statfsFreeBytes(dir: string): Promise<number> {
  let current = path.resolve(dir);
  for (;;) {
    try {
      const s = await statfs(current);
      return Number(s.bavail) * Number(s.bsize);
    } catch (err) {
      const parent = path.dirname(current);
      if (parent === current) {
        throw err;
      }
      current = parent;
    }
  }
}

/** `<store>/objects/<sha256>`. Refuses anything that is not a lowercase sha256,
 *  so no artifact field can steer a path out of the store. */
export function objectPath(storeDir: string, sha256: string): string {
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`not a sha256: ${JSON.stringify(sha256)}`);
  }
  return path.join(storeDir, "objects", sha256);
}

/** `<store>/runtimes/<sha256-of-archive>/`, where an archive is extracted. */
export function runtimeDir(storeDir: string, sha256: string): string {
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`not a sha256: ${JSON.stringify(sha256)}`);
  }
  return path.join(storeDir, "runtimes", sha256);
}

// ---- errors ----------------------------------------------------------------

/** The final bytes are not the pinned ones (size or sha256). The `.partial` is
 *  already deleted when this is thrown: fail closed, never keep unverified bytes. */
export class ArtifactVerifyError extends Error {
  constructor(
    readonly file: string,
    readonly expected: string,
    readonly got: string,
  ) {
    super(`${file} failed verification: expected ${expected}, got ${got}`);
    this.name = "ArtifactVerifyError";
  }
}

/** The pinned URL answered 404 or 410: the catalogue row's artifact is gone and
 *  no other URL is ever substituted (Invariant 3). */
export class ArtifactGoneError extends Error {
  constructor(
    readonly file: string,
    readonly url: string,
    readonly status: number,
  ) {
    super(`${file} is gone from ${hostOf(url)} (HTTP ${status})`);
    this.name = "ArtifactGoneError";
  }
}

/** Not enough free disk for what is left to download plus 1 GiB of slack.
 *  Thrown before any request. */
export class DiskSpaceError extends Error {
  constructor(
    readonly dir: string,
    readonly freeBytes: number,
    readonly neededBytes: number,
  ) {
    super(`not enough free disk at ${dir}: ${freeBytes} bytes free, ${neededBytes} bytes needed (the download plus 1 GiB)`);
    this.name = "DiskSpaceError";
  }
}

function abortError(): Error {
  const err = new Error("download aborted");
  err.name = "AbortError";
  return err;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "<bad url>";
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- downloads --------------------------------------------------------------

export interface DownloadDeps {
  fetch?: typeof fetch;
  now?: () => number;
  log?: (l: string) => void;
  /** Default `freeBytes`. Injected so the disk check is testable. */
  freeBytes?: (dir: string) => Promise<number | undefined>;
  /** The locks' view of other processes. Injected so pid reuse is testable. */
  probe?: ProcessProbe;
}

export interface DownloadProgress {
  received: number;
  total: number;
  bytesPerSec?: number;
  etaSec?: number;
}

export interface DownloadOpts extends DownloadDeps {
  signal: AbortSignal;
  onProgress?: (p: DownloadProgress) => void;
}

/** Free bytes on the filesystem `dir` will land on (its nearest existing
 *  ancestor); undefined when it cannot be read. */
export async function freeBytes(dir: string): Promise<number | undefined> {
  try {
    return await statfsFreeBytes(dir);
  } catch {
    return undefined;
  }
}

async function sizeOf(file: string): Promise<number | undefined> {
  try {
    const s = await stat(file);
    return s.isFile() ? s.size : undefined;
  } catch {
    return undefined;
  }
}

/** Streaming sha256 of a whole file. */
export async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(file);
  try {
    for await (const chunk of stream) {
      if (signal?.aborted) {
        throw abortError();
      }
      hash.update(chunk as Buffer);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest("hex");
}

/** The first byte offset of a `Content-Range: bytes a-b/n` header. */
function contentRangeStart(header: string | null): number | undefined {
  const m = header === null ? null : /^bytes\s+(\d+)-\d+\/(?:\d+|\*)$/i.exec(header.trim());
  return m ? Number(m[1]) : undefined;
}

/** Rate over the last `RATE_WINDOW_MS`, from samples kept at most every 100 ms. */
class RateMeter {
  private readonly samples: { t: number; received: number }[] = [];
  note(t: number, received: number): void {
    const last = this.samples[this.samples.length - 1];
    if (last === undefined || t - last.t >= 100) {
      this.samples.push({ t, received });
    } else {
      last.received = received;
    }
    while (this.samples.length > 2 && t - this.samples[0].t > RATE_WINDOW_MS) {
      this.samples.shift();
    }
  }
  bytesPerSec(): number | undefined {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    if (first === undefined || last === undefined || last.t - first.t < 200) {
      return undefined;
    }
    return ((last.received - first.received) * 1000) / (last.t - first.t);
  }
}

/**
 * The artifact's verified object path, downloading what is missing.
 *
 * - A present object of the right size whose sha256 matches: no request at all.
 *   A present object that is wrong is deleted and fetched again.
 * - Bytes go to `<object>.partial`. A `.partial` resumes with `Range`; a 206 at
 *   the asked offset appends, a 200 restarts from zero, and 404/410 is
 *   `ArtifactGoneError`. Every request goes to the ORIGINAL pinned URL (fetch
 *   follows the redirect each time), never a cached signed redirect target.
 * - The disk check runs before any request.
 * - The finished `.partial` is checked (size, then a streaming sha256 of the
 *   whole file) and only then renamed. A mismatch deletes it and throws
 *   `ArtifactVerifyError`. An abort or a network failure keeps it: the next
 *   click resumes there.
 * - `<object>.lock` is held across the whole of it, so two windows never share
 *   one `.partial`. A second caller waits (until its signal aborts), then finds
 *   the object present and makes no request.
 */
export async function downloadArtifact(storeDir: string, a: Artifact, opts: DownloadOpts): Promise<string> {
  return withObjectLock(storeDir, a, opts, () => downloadLocked(storeDir, a, opts));
}

async function withObjectLock<T>(storeDir: string, a: Artifact, opts: DownloadOpts, fn: () => Promise<T>): Promise<T> {
  const obj = objectPath(storeDir, a.sha256);
  if (opts.signal.aborted) {
    throw abortError();
  }
  return withFileLock(`${obj}.lock`, { label: "download", what: `installing ${a.file}`, log: opts.log, signal: opts.signal, probe: opts.probe }, fn);
}

/** Present + size + sha256 match: the object path. A wrong copy is deleted. */
async function presentObject(obj: string, a: Artifact, opts: DownloadOpts, tag: string): Promise<string | undefined> {
  const log = opts.log ?? (() => undefined);
  const present = await sizeOf(obj);
  if (present === undefined) {
    return undefined;
  }
  if (present === a.sizeBytes) {
    const got = await sha256File(obj, opts.signal);
    if (got === a.sha256) {
      log(`[store] present ${tag}: size and sha256 match, nothing to download`);
      return obj;
    }
    log(`[store] verify failed ${tag}: stored sha256 ${got}, expected ${a.sha256}; deleting it`);
  } else {
    log(`[store] verify failed ${tag}: stored ${present} bytes, expected ${a.sizeBytes}; deleting it`);
  }
  await rm(obj, { force: true });
  return undefined;
}

async function downloadLocked(storeDir: string, a: Artifact, opts: DownloadOpts): Promise<string> {
  const log = opts.log ?? (() => undefined);
  const obj = objectPath(storeDir, a.sha256);
  const part = `${obj}.partial`;
  const tag = `${a.file} (${a.sha256.slice(0, 12)})`;
  if ((await presentObject(obj, a, opts, tag)) !== undefined) {
    return obj;
  }

  await mkdir(path.dirname(obj), { recursive: true });
  let have = (await sizeOf(part)) ?? 0;
  if (have > a.sizeBytes) {
    log(`[store] discard ${tag}.partial: ${have} bytes is more than the pinned ${a.sizeBytes}`);
    await rm(part, { force: true });
    have = 0;
  }

  if (have < a.sizeBytes) {
    const remaining = a.sizeBytes - have;
    const free = await (opts.freeBytes ?? freeBytes)(storeDir);
    if (free !== undefined && free < remaining + GIB) {
      log(`[store] disk check failed ${tag}: ${free} bytes free, ${remaining + GIB} needed`);
      throw new DiskSpaceError(storeDir, free, remaining + GIB);
    }
    await fetchInto(a, part, have, opts, log, tag);
  }

  // The final file, as it is on disk: size first, then a full streaming sha256.
  const size = (await sizeOf(part)) ?? 0;
  if (size !== a.sizeBytes) {
    await rm(part, { force: true });
    log(`[store] verify failed ${tag}: ${size} bytes, expected ${a.sizeBytes}; deleted`);
    throw new ArtifactVerifyError(a.file, `${a.sizeBytes} bytes`, `${size} bytes`);
  }
  const got = await sha256File(part, opts.signal);
  if (got !== a.sha256) {
    await rm(part, { force: true });
    log(`[store] verify failed ${tag}: sha256 ${got}, expected ${a.sha256}; deleted`);
    throw new ArtifactVerifyError(a.file, `sha256 ${a.sha256}`, `sha256 ${got}`);
  }
  if (opts.signal.aborted) {
    throw abortError(); // verified, kept as .partial: the next call re-hashes it
  }
  await rename(part, obj);
  log(`[store] verified ${tag}: ${a.sizeBytes} bytes, sha256 ok`);
  return obj;
}

async function fetchInto(
  a: Artifact,
  part: string,
  startAt: number,
  opts: DownloadOpts,
  log: (l: string) => void,
  tag: string,
): Promise<void> {
  const fetchImpl = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const host = hostOf(a.url);
  let have = startAt;
  // At most one restart from zero: a 416 or a 206 at the wrong offset.
  for (let attempt = 0; ; attempt++) {
    const resumeAt = have;
    log(`[store] download ${tag} from ${host}${resumeAt > 0 ? `, resuming at byte ${resumeAt}` : ""}`);
    let res: Response;
    try {
      res = await fetchImpl(a.url, {
        signal: opts.signal,
        redirect: "follow",
        ...(resumeAt > 0 ? { headers: { Range: `bytes=${resumeAt}-` } } : {}),
      });
    } catch (err) {
      if (opts.signal.aborted) {
        throw abortError();
      }
      log(`[store] download failed ${tag}: ${host} unreachable: ${message(err)}`);
      throw new Error(`download of ${a.file} from ${host} failed: ${message(err)}`, { cause: err });
    }
    const drop = (): void => void res.body?.cancel().catch(() => undefined);
    if (res.status === 404 || res.status === 410) {
      drop();
      log(`[store] artifact gone ${tag}: HTTP ${res.status} from ${host}`);
      throw new ArtifactGoneError(a.file, a.url, res.status);
    }
    const restart = async (why: string): Promise<boolean> => {
      drop();
      if (attempt > 0) {
        return false;
      }
      log(`[store] restart ${tag} from zero: ${why}`);
      await rm(part, { force: true });
      have = 0;
      return true;
    };
    if (res.status === 416 && resumeAt > 0) {
      if (await restart("the server refused the resume range (HTTP 416)")) {
        continue;
      }
    }
    if (!res.ok || res.body === null) {
      drop();
      log(`[store] download failed ${tag}: HTTP ${res.status} from ${host}`);
      throw new HttpStatusError("store", res.status, `download of ${a.file} from ${host} answered HTTP ${res.status}`);
    }
    let append = false;
    if (res.status === 206) {
      const start = contentRangeStart(res.headers.get("content-range"));
      if (start !== resumeAt) {
        if (await restart(`the server resumed at ${start ?? "an unreadable offset"}, not ${resumeAt}`)) {
          continue;
        }
        throw new Error(`download of ${a.file} from ${host} resumed at the wrong offset`);
      }
      append = resumeAt > 0;
    } else if (resumeAt > 0) {
      // A 200 to a Range request is the whole file again.
      log(`[store] restart ${tag} from zero: ${host} answered the range with the whole file`);
    }

    let received = append ? resumeAt : 0;
    const meter = new RateMeter();
    let lastEmit = Number.NEGATIVE_INFINITY;
    const emit = (): void => {
      const t = now();
      meter.note(t, received);
      lastEmit = t;
      const rate = meter.bytesPerSec();
      opts.onProgress?.({
        received,
        total: a.sizeBytes,
        ...(rate !== undefined ? { bytesPerSec: rate } : {}),
        ...(rate !== undefined && rate > 0 ? { etaSec: Math.max(0, a.sizeBytes - received) / rate } : {}),
      });
    };
    try {
      await writeBody(res.body, part, {
        signal: opts.signal,
        append,
        onChunk: (chunk) => {
          received += chunk.byteLength;
          const t = now();
          if (t - lastEmit >= PROGRESS_EVERY_MS) {
            emit();
          } else {
            meter.note(t, received);
          }
        },
      });
    } catch (err) {
      if (opts.signal.aborted) {
        log(`[store] download paused ${tag} at ${received} of ${a.sizeBytes} bytes (cancelled); it resumes there`);
        throw abortError();
      }
      log(`[store] download failed ${tag} at ${received} of ${a.sizeBytes} bytes from ${host}: ${message(err)}`);
      throw new Error(
        `download of ${a.file} from ${host} failed at ${received} of ${a.sizeBytes} bytes: ${message(err)}; it resumes there on the next try`,
        { cause: err },
      );
    }
    emit();
    if (received < a.sizeBytes) {
      log(`[store] download ended early ${tag}: ${received} of ${a.sizeBytes} bytes from ${host}`);
      throw new Error(`download of ${a.file} from ${host} ended at ${received} of ${a.sizeBytes} bytes; it resumes there on the next try`);
    }
    return;
  }
}

// ---- the FIM model ------------------------------------------------------------------

export interface InstallFimOpts extends DownloadOpts {
  /** The Ollama models dir to look in (its `blobs/`). When set, it is the only
   *  place looked; absent, `ollamaBlobCandidates` decides. */
  ollamaModelsDir?: string;
  /** Default `process.env` (`OLLAMA_MODELS`). */
  env?: NodeJS.ProcessEnv;
  /** Default `os.homedir()`. */
  home?: string;
  /** Default `process.platform`. */
  platform?: string;
  /** Default `FIM_ROW.artifact`. Injected by tests, which cannot hold the real blob. */
  artifact?: Artifact;
}

/** Where a local Ollama keeps the FIM blob: `$OLLAMA_MODELS/blobs`, the user's
 *  `~/.ollama/models/blobs`, and on Linux the system service's. */
export function ollamaBlobCandidates(env: NodeJS.ProcessEnv, home: string, platform: string, sha256: string = FIM_ROW.sha256): string[] {
  const name = `sha256-${sha256}`;
  const dirs: string[] = [];
  if (env.OLLAMA_MODELS) {
    dirs.push(path.join(env.OLLAMA_MODELS, "blobs"));
  }
  dirs.push(path.join(home, ".ollama", "models", "blobs"));
  if (platform === "linux") {
    dirs.push("/usr/share/ollama/.ollama/models/blobs");
  }
  return [...new Set(dirs)].map((d) => path.join(d, name));
}

/**
 * The FIM model's verified object path (C3). An upgrader's local Ollama blob is
 * used first when its sha256 verifies: hard-linked into the store when the
 * filesystem allows, else copied (and the copy verified). The blob is never
 * moved or written. Otherwise the pinned registry artifact is downloaded.
 */
export async function installFim(storeDir: string, opts: InstallFimOpts): Promise<string> {
  const log = opts.log ?? (() => undefined);
  const a = opts.artifact ?? FIM_ROW.artifact;
  const obj = objectPath(storeDir, a.sha256);
  const tag = `${a.file} (${a.sha256.slice(0, 12)})`;
  return withObjectLock(storeDir, a, opts, async () => {
    if ((await presentObject(obj, a, opts, tag)) !== undefined) {
      return obj;
    }
    const candidates =
      opts.ollamaModelsDir !== undefined
        ? [path.join(opts.ollamaModelsDir, "blobs", `sha256-${a.sha256}`)]
        : ollamaBlobCandidates(opts.env ?? process.env, opts.home ?? os.homedir(), opts.platform ?? process.platform, a.sha256);
    for (const candidate of candidates) {
      // The file itself, not a symlink to it: hard-linking a relative symlink
      // into the store would leave a dangling link at the object path.
      const blob = await realpath(candidate).catch(() => undefined);
      if (blob === undefined || (await sizeOf(blob)) !== a.sizeBytes) {
        continue;
      }
      if ((await sha256File(blob, opts.signal)) !== a.sha256) {
        log(`[store] local Ollama blob ${candidate} does not verify; not using it`);
        continue;
      }
      await mkdir(path.dirname(obj), { recursive: true });
      const tmp = `${obj}.local-${randomBytes(6).toString("hex")}`;
      let how = "hard link";
      try {
        try {
          await link(blob, tmp);
        } catch {
          how = "copy";
          await copyFile(blob, tmp, fsConstants.COPYFILE_EXCL);
        }
        if ((await sizeOf(tmp)) !== a.sizeBytes || (await sha256File(tmp, opts.signal)) !== a.sha256) {
          await rm(tmp, { force: true });
          log(`[store] the ${how} of ${blob} did not verify; downloading instead`);
          break;
        }
        if (opts.signal.aborted) {
          throw abortError();
        }
        await rename(tmp, obj);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
      log(`[store] ${a.file} from the local Ollama blob ${blob} (${how}, sha256 verified): nothing downloaded`);
      return obj;
    }
    return downloadLocked(storeDir, a, opts);
  });
}

// ---- runtimes -----------------------------------------------------------------

/** What a launch needs from an installed runtime. */
export interface RuntimePaths {
  exe: string;
  /** Directories holding the runtime's shared libraries (the binary's own
   *  folder first, then cudart's). `LD_LIBRARY_PATH` on Linux. */
  libDirs: string[];
}

export interface TarResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
export type TarFn = (args: string[], signal?: AbortSignal) => Promise<TarResult>;

/** Windows: the bsdtar Windows ships, by full path. A GNU tar earlier on PATH
 *  (Git for Windows, MSYS2, Cygwin) cannot read a .zip, which every pinned
 *  Windows runtime is. */
function tarCommand(): string {
  if (process.platform !== "win32") {
    return "tar";
  }
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
  return path.win32.join(root, "System32", "tar.exe");
}

/** The system `tar` (GNU tar on Linux, bsdtar on macOS and Windows 10+). An
 *  abort kills it and rejects with AbortError. */
export const systemTar: TarFn = (args, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    // Its own process group off Windows, so an abort also kills the gzip or xz
    // it spawned (which holds the output pipes open after tar itself dies).
    const group = process.platform !== "win32";
    const child = spawn(tarCommand(), args, { stdio: ["ignore", "pipe", "pipe"], detached: group, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const onAbort = (): void => {
      try {
        if (group && child.pid !== undefined) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => {
      signal?.removeEventListener("abort", onAbort);
      reject(e);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      resolve({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), exitCode: code ?? -1 });
    });
  });

/** Why an archive member name may not be extracted, or undefined when it may:
 *  an absolute path (POSIX, drive letter or UNC) or any `..` segment. */
export function unsafeMember(name: string): string | undefined {
  const n = name.replace(/\\/g, "/");
  if (n.startsWith("/") || /^[A-Za-z]:/.test(n)) {
    return "absolute path";
  }
  if (n.split("/").some((seg) => seg === "..")) {
    return "`..` segment";
  }
  return undefined;
}

function tarArgs(archive: string, list: boolean): string[] {
  const zip = archive.toLowerCase().endsWith(".zip");
  // bsdtar reads a zip with plain -t/-x; gzip needs -z for GNU tar.
  return [list ? (zip ? "-tf" : "-tzf") : zip ? "-xf" : "-xzf", archive];
}

/** Depth-first over `root`. `strict` throws on a directory it cannot read
 *  (extraction must see every entry); otherwise such a directory is skipped. */
async function walk(
  root: string,
  depth: number,
  visit: (p: string, isDir: boolean, isLink: boolean) => Promise<void>,
  strict = false,
): Promise<void> {
  if (depth < 0) {
    return;
  }
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (strict) {
      throw err;
    }
    return;
  }
  for (const e of entries) {
    const p = path.join(root, e.name);
    await visit(p, e.isDirectory(), e.isSymbolicLink());
    if (e.isDirectory()) {
      await walk(p, depth - 1, visit, strict);
    }
  }
}

/** `rm -rf` that also removes a tree holding directories it may not read or
 *  write (an archive can set any mode): it opens them up first. */
async function removeTree(p: string): Promise<void> {
  try {
    await rm(p, { recursive: true, force: true });
    return;
  } catch {
    // fall through: open up every directory, then try again
  }
  const openUp = async (q: string): Promise<void> => {
    const st = await lstat(q).catch(() => undefined);
    if (st === undefined || !st.isDirectory()) {
      return;
    }
    await chmod(q, 0o700).catch(() => undefined);
    for (const e of await readdir(q).catch(() => [] as string[])) {
      await openUp(path.join(q, e));
    }
  };
  await openUp(p);
  await rm(p, { recursive: true, force: true });
}

/** Why a symlink target may not stay in a runtime folder: absolute, or any
 *  `..` segment. Lexical on purpose: a chain of individually harmless relative
 *  links can still climb out, and no runtime this product pins needs `..`. */
export function unsafeLinkTarget(target: string): string | undefined {
  const t = target.replace(/\\/g, "/");
  if (t.startsWith("/") || /^[A-Za-z]:/.test(t)) {
    return "absolute target";
  }
  if (t.split("/").some((seg) => seg === "..")) {
    return "`..` in its target";
  }
  return undefined;
}

/**
 * Extracts `archive` into `dir` with the system tar: list first and refuse any
 * absolute or `..` member, extract into `<dir>.partial`, refuse any symlink (at
 * any depth) whose target is absolute or carries a `..`, then rename. Never
 * extracts into a directory that exists.
 */
export async function extractArchive(
  archive: string,
  dir: string,
  opts: { tar?: TarFn; log?: (l: string) => void; signal?: AbortSignal } = {},
): Promise<void> {
  const tar = opts.tar ?? systemTar;
  const log = opts.log ?? (() => undefined);
  const name = path.basename(archive);
  const signal = opts.signal;
  if (signal?.aborted) {
    throw abortError();
  }
  const listed = await tar(tarArgs(archive, true), signal);
  if (listed.exitCode !== 0) {
    log(`[store] extract refused ${name}: tar could not list it (exit ${listed.exitCode}): ${listed.stderr.trim().slice(0, 200)}`);
    throw new Error(`could not list ${name} (tar exit ${listed.exitCode})`);
  }
  for (const member of listed.stdout.split("\n")) {
    const m = member.replace(/\r$/, "");
    if (m === "") {
      continue;
    }
    const why = unsafeMember(m);
    if (why !== undefined) {
      log(`[store] extract refused ${name}: member ${JSON.stringify(m)} is an ${why}`);
      throw new Error(`refusing to extract ${name}: member ${JSON.stringify(m)} is an ${why}`);
    }
  }
  const staging = `${dir}.partial`;
  await removeTree(staging);
  await mkdir(staging, { recursive: true });
  try {
    const done = await tar([...tarArgs(archive, false), "-C", staging], signal);
    if (done.exitCode !== 0) {
      log(`[store] extract failed ${name}: tar exit ${done.exitCode}: ${done.stderr.trim().slice(0, 200)}`);
      throw new Error(`could not extract ${name} (tar exit ${done.exitCode})`);
    }
    let escape: string | undefined;
    try {
      await walk(
        staging,
        Number.POSITIVE_INFINITY,
        async (p, _isDir, isLink) => {
          if (!isLink || escape !== undefined) {
            return;
          }
          const target = await readlink(p);
          if (unsafeLinkTarget(target) !== undefined) {
            escape = `${path.relative(staging, p)} -> ${target}`;
          }
        },
        true,
      );
    } catch (err) {
      // Fail closed: a directory the check cannot read may hide a link.
      log(`[store] extract refused ${name}: could not read every entry (${message(err)})`);
      throw new Error(`refusing ${name}: a folder in it cannot be read, so its links cannot be checked`);
    }
    if (escape !== undefined) {
      log(`[store] extract refused ${name}: symlink ${escape} points out of the runtime folder`);
      throw new Error(`refusing ${name}: symlink ${escape} points out of the runtime folder`);
    }
    if (signal?.aborted) {
      throw abortError();
    }
    await rename(staging, dir);
  } catch (err) {
    await removeTree(staging);
    if (signal?.aborted) {
      log(`[store] extract of ${name} cancelled`);
      throw abortError();
    }
    throw err;
  }
  log(`[store] extracted ${name} -> ${dir}`);
}

const LIB_RE = /\.(so(\.\d+)*|dylib|dll)$/;

/** The runtime's paths in its extracted folders: the first `exe` found, and
 *  every folder holding a shared library, the exe's own folder first. */
export async function locateRuntime(dirs: readonly string[], exeName: string): Promise<RuntimePaths | undefined> {
  let exe: string | undefined;
  const libDirs: string[] = [];
  for (const root of dirs) {
    await walk(root, 4, async (p, isDir) => {
      if (isDir) {
        return;
      }
      const base = path.basename(p);
      if (exe === undefined && base === exeName) {
        exe = p;
      }
      if (LIB_RE.test(base) && !libDirs.includes(path.dirname(p))) {
        libDirs.push(path.dirname(p));
      }
    });
  }
  if (exe === undefined) {
    return undefined;
  }
  const own = path.dirname(exe);
  return { exe, libDirs: [own, ...libDirs.filter((d) => d !== own)] };
}

export interface InstallRuntimeOpts extends DownloadOpts {
  /** Default: the pinned llama.cpp archive and cudart for `platformKey`. */
  artifacts?: { archive: Artifact; cudart: Artifact };
  /** Default: the pinned build's exe name for `platformKey`. */
  exeName?: string;
  tar?: TarFn;
  /** Progress per archive, in download order. */
  onArtifact?: (a: Artifact, index: number, count: number) => void;
}

/** Downloads the runtime archives (binary, then cudart) and extracts each into
 *  its own `<store>/runtimes/<sha256-of-archive>/`. An archive already extracted
 *  is not downloaded again. */
export async function installRuntime(storeDir: string, platformKey: string, opts: InstallRuntimeOpts): Promise<RuntimePaths> {
  const log = opts.log ?? (() => undefined);
  const artifacts = opts.artifacts ? [opts.artifacts.archive, opts.artifacts.cudart] : llamaRuntimeArtifacts(platformKey);
  const exeName = opts.exeName ?? LLAMA_CPP_RELEASE.builds[platformKey]?.exe;
  if (artifacts.length === 0 || exeName === undefined) {
    log(`[store] no pinned llama.cpp runtime for ${platformKey}`);
    throw new Error(`no pinned llama.cpp runtime for ${platformKey}`);
  }
  const dirs: string[] = [];
  for (const [i, a] of artifacts.entries()) {
    opts.onArtifact?.(a, i, artifacts.length);
    const dir = runtimeDir(storeDir, a.sha256);
    const extracted = async (): Promise<boolean> => (await stat(dir).catch(() => undefined))?.isDirectory() === true;
    if (await extracted()) {
      log(`[store] present runtime ${a.file}: already extracted at ${dir}`);
    } else {
      // One installer per archive: the staging folder is shared, so a second
      // window waits, then finds the folder in place.
      const lockOpts = { label: "runtime", what: `installing ${a.file}`, log, signal: opts.signal, probe: opts.probe };
      await withFileLock(`${dir}.lock`, lockOpts, async () => {
        if (await extracted()) {
          log(`[store] present runtime ${a.file}: extracted by another editor at ${dir}`);
          return;
        }
        const obj = await downloadArtifact(storeDir, a, opts);
        await extractArchive(obj, dir, { tar: opts.tar, log, signal: opts.signal });
      });
    }
    dirs.push(dir);
  }
  if (opts.signal.aborted) {
    throw abortError();
  }
  const found = await locateRuntime(dirs, exeName);
  if (found === undefined) {
    // A security product that quarantined the binary after extraction lands
    // here too (research/runtime-distribution.md, Defender): name it.
    log(`[store] runtime broken: no ${exeName} under ${dirs.join(", ")}`);
    throw new Error(`the llama.cpp runtime has no ${exeName} after extraction (was it quarantined?)`);
  }
  log(`[store] runtime ${found.exe} libs=${found.libDirs.join(path.delimiter)}`);
  return found;
}

// ---- manifest -----------------------------------------------------------------

/** Which editor installed what (C2, C7): per row, the sha256 of every object
 *  that row uses (its artifacts, its runtime archive + cudart, and the FIM blob
 *  when installed with autocomplete). Garbage collection keeps anything any row
 *  of any editor lists, so an editor on another catalogue never deletes this
 *  one's files; shared objects are listed under every row that uses them. */
export interface Manifest {
  version: 1;
  registrations: Record<string /*editorId*/, { rows: Record<string /*rowId*/, string[] /*sha256s*/>; at: string }>;
}

export interface ManifestOpts {
  log?: (l: string) => void;
  /** How long to wait for another holder before giving up. */
  lockWaitMs?: number;
  probe?: ProcessProbe;
}

function manifestPath(storeDir: string): string {
  return path.join(storeDir, "manifest.json");
}

async function readText(p: string): Promise<string | undefined> {
  try {
    return await readFile(p, "utf8");
  } catch {
    return undefined;
  }
}

/** What the lock needs to know about a process. Injectable, so a test can fake
 *  a reused pid. Never signals: `kill(pid, 0)` only asks whether it exists. */
export interface ProcessProbe {
  alive(pid: number): boolean;
  /** The process's start time (linux: field 22 of `/proc/<pid>/stat`, in clock
   *  ticks since boot); undefined where there is no such file. */
  startTime(pid: number): Promise<number | undefined>;
}

/** Field 22 of a `/proc/<pid>/stat` line. The command name (field 2) is in
 *  parentheses and may hold spaces or parentheses, so count from the last `)`. */
export function parseProcStatStart(stat: string): number | undefined {
  const close = stat.lastIndexOf(")");
  if (close === -1) {
    return undefined;
  }
  // After ")" the fields start at 3 (state); field 22 is the 20th of them.
  const v = Number(stat.slice(close + 1).trim().split(/\s+/)[19]);
  return Number.isInteger(v) && v >= 0 ? v : undefined;
}

export const systemProcessProbe: ProcessProbe = {
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  async startTime(pid) {
    if (process.platform !== "linux") {
      return undefined;
    }
    const text = await readText(`/proc/${pid}/stat`);
    return text === undefined ? undefined : parseProcStatStart(text);
  },
};

function validPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

/** This process's lock body: `{pid, start, nonce}` (C10). */
async function lockBody(probe: ProcessProbe): Promise<string> {
  const start = await probe.startTime(process.pid);
  return JSON.stringify({ pid: process.pid, ...(start !== undefined ? { start } : {}), nonce: randomBytes(8).toString("hex") });
}

/** C10: a lock is stale only when its holder is dead. Stale when the body is
 *  not a lock body, the pid is not a live positive integer, or a recorded
 *  `start` differs from that pid's start time now (the pid was reused). No age
 *  rule: a live holder keeps its lock however long it runs. */
export async function lockIsStale(body: string, probe?: ProcessProbe): Promise<boolean> {
  const p = probe !== null && typeof probe === "object" ? probe : systemProcessProbe;
  let held: { pid?: unknown; start?: unknown } | null;
  try {
    held = JSON.parse(body) as { pid?: unknown; start?: unknown } | null;
  } catch {
    return true;
  }
  if (held === null || typeof held !== "object" || !validPid(held.pid) || !p.alive(held.pid)) {
    return true;
  }
  // `start` is a JSON number. Anything else (absent, a string a different
  // release wrote, garbage) is unknown, and an unknown start never breaks the
  // lock of a live pid: a false break runs two holders at once.
  if (typeof held.start !== "number" || !Number.isFinite(held.start)) {
    return false;
  }
  const now = await p.startTime(held.pid);
  return now !== undefined && now !== held.start;
}

/** A waiter gave up: another window holds the lock. */
export class LockHeldError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LockHeldError";
  }
}

export interface FileLockOpts {
  /** Names the lock in log lines ("manifest", "download", "runtime"). */
  label: string;
  /** What the holder is doing, for the waiter's error: "installing <file>". */
  what: string;
  log?: (l: string) => void;
  /** Give up after this long. Default: wait until `signal` aborts. */
  waitMs?: number;
  /** Stop waiting when this aborts. */
  signal?: AbortSignal;
  probe?: ProcessProbe;
}

/** One `link()` attempt at `lock` with `body`: true when this call made it.
 *  The body is complete in a private tmp file first, so the lock is never seen
 *  empty or half-written. */
async function tryLink(lock: string, body: string): Promise<boolean> {
  const tmp = `${lock}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(tmp, body, { flag: "wx" });
  try {
    await link(tmp, lock);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw err;
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

/** Unlink `file` only if it still holds `bytes`. Safe against the holder of
 *  `bytes` (dead, or us) and anyone excluded by the lock the caller holds. */
async function unlinkIfBytes(file: string, bytes: string): Promise<boolean> {
  if ((await readText(file)) !== bytes) {
    return false;
  }
  try {
    await unlink(file);
  } catch (err) {
    // Gone already counts as removed; any other failure did not remove it.
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  return true;
}

/** Break `lock` if it still holds `stale`, under the breaker lock
 *  `<lock>.break` (C10). Never renames a lock aside. True when it was broken. */
async function breakStale(lock: string, stale: string, probe: ProcessProbe): Promise<boolean> {
  const breaker = `${lock}.break`;
  const mine = await lockBody(probe);
  if (!(await tryLink(breaker, mine))) {
    // A breaker whose holder died mid-break is itself stale: clear it, retry later.
    const other = await readText(breaker);
    if (other !== undefined && (await lockIsStale(other, probe))) {
      await unlinkIfBytes(breaker, other);
    }
    return false;
  }
  try {
    return await unlinkIfBytes(lock, stale);
  } finally {
    await unlinkIfBytes(breaker, mine);
  }
}

/**
 * An exclusive lock file held across `fn` (C8 creation, C10 staleness).
 * `link()` creates the lock with its whole body `{pid, start, nonce}`; EEXIST
 * means held. A lock whose holder is dead is broken under `<lock>.break`, only
 * if it still holds the bytes judged stale. A waiter waits until its signal
 * aborts (or `waitMs` runs out), then throws `LockHeldError`. Release unlinks
 * the lock only if it still holds this holder's own bytes.
 */
export async function withFileLock<T>(lock: string, opts: FileLockOpts, fn: () => Promise<T>): Promise<T> {
  const log = opts.log ?? (() => undefined);
  const probe = opts.probe ?? systemProcessProbe;
  await mkdir(path.dirname(lock), { recursive: true });
  const deadline = opts.waitMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + opts.waitMs;
  const body = await lockBody(probe);
  let waitedOn: string | undefined;
  for (;;) {
    if (opts.signal?.aborted) {
      if (waitedOn !== undefined) {
        log(`[store] stopped waiting for the ${opts.label} lock ${path.basename(lock)}: held by ${waitedOn.slice(0, 120)}`);
        throw new LockHeldError(`another Column 80 window is ${opts.what}`);
      }
      throw abortError();
    }
    if (await tryLink(lock, body)) {
      break;
    }
    const seen = await readText(lock);
    if (seen !== undefined && (await lockIsStale(seen, probe))) {
      if (await breakStale(lock, seen, probe)) {
        log(`[store] broke a stale ${opts.label} lock ${path.basename(lock)}: ${seen.slice(0, 120)}`);
      } else {
        await new Promise((r) => setTimeout(r, 5)); // another breaker is at it
      }
      // The deadline holds on this branch too: a stale lock whose breaker a
      // live process holds must not keep a waiter past `waitMs`.
      if (Date.now() > deadline) {
        log(`[store] gave up waiting for the ${opts.label} lock ${path.basename(lock)}: a stale holder could not be broken: ${seen.slice(0, 120)}`);
        throw new LockHeldError(`another Column 80 window is ${opts.what}`);
      }
      continue;
    }
    waitedOn = seen ?? waitedOn;
    if (Date.now() > deadline) {
      log(`[store] gave up waiting for the ${opts.label} lock ${path.basename(lock)}: held by ${(seen ?? "").slice(0, 120)}`);
      throw new LockHeldError(`another Column 80 window is ${opts.what}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    return await fn();
  } finally {
    await unlinkIfBytes(lock, body);
  }
}

function withManifestLock<T>(storeDir: string, opts: ManifestOpts, fn: () => Promise<T>): Promise<T> {
  return withFileLock(
    path.join(storeDir, "manifest.lock"),
    { label: "manifest", what: "updating the store manifest", log: opts.log, waitMs: opts.lockWaitMs ?? LOCK_WAIT_MS, probe: opts.probe },
    fn,
  );
}

/** The manifest exists but cannot be trusted: unreadable, not JSON, or another
 *  version. Nothing is removed or overwritten while this is thrown, because an
 *  empty reading would make garbage collection delete every object. */
export class ManifestUnreadableError extends Error {
  constructor(
    readonly file: string,
    readonly why: string,
  ) {
    super(`the store manifest ${file} is unreadable (${why}); nothing was changed`);
    this.name = "ManifestUnreadableError";
  }
}

/** The manifest; an empty one only when the file does not exist. */
export async function readManifest(storeDir: string): Promise<Manifest> {
  const file = manifestPath(storeDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, registrations: {} };
    }
    throw new ManifestUnreadableError(file, message(err));
  }
  let m: Partial<Manifest> | null;
  try {
    m = JSON.parse(text) as Partial<Manifest> | null;
  } catch (err) {
    throw new ManifestUnreadableError(file, `not JSON: ${message(err)}`);
  }
  if (m === null || typeof m !== "object" || m.version !== 1) {
    throw new ManifestUnreadableError(file, `version ${JSON.stringify(m?.version)}, this build reads version 1`);
  }
  if (m.registrations === null || typeof m.registrations !== "object" || Array.isArray(m.registrations)) {
    throw new ManifestUnreadableError(file, "no registrations object");
  }
  const registrations: Manifest["registrations"] = {};
  for (const [editor, r] of Object.entries(m.registrations)) {
    if (r && r.rows && typeof r.rows === "object" && !Array.isArray(r.rows)) {
      const rows: Record<string, string[]> = {};
      for (const [row, objects] of Object.entries(r.rows as Record<string, unknown>)) {
        rows[row] = Array.isArray(objects) ? objects.filter((x): x is string => typeof x === "string" && SHA256_RE.test(x)) : [];
      }
      registrations[editor] = { rows, at: String(r.at ?? "") };
    }
  }
  return { version: 1, registrations };
}

/** This editor's rows and their objects (C7), read under C9's rules: an
 *  unreadable manifest throws `ManifestUnreadableError`, a missing one is empty.
 *  A read, so it takes no lock (session-v97 F10). */
export async function readRegistrations(storeDir: string, editorId: string): Promise<Record<string, string[]>> {
  const m = await readManifest(storeDir);
  const rows = m.registrations[editorId]?.rows ?? {};
  return Object.fromEntries(Object.entries(rows).map(([row, objects]) => [row, [...objects]]));
}

/** The id an editor registers under (F2): sha256 (hex, first 16) of the real
 *  path of the folder holding the extension, i.e. the editor's extensions dir.
 *  The extension (from its own path) and `dist/uninstall.js` (from its
 *  `__dirname`) both compute it, and it survives an update, which changes only
 *  the extension's own folder name. A path that cannot be resolved is hashed as
 *  given. */
export function editorIdFor(extensionPath: string): string {
  const dir = path.dirname(path.resolve(extensionPath));
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    real = dir;
  }
  return createHash("sha256").update(real).digest("hex").slice(0, 16);
}

// ---- the managed record and the setup journal (session-v97 F13, F14) ---------
//
//   <store>/records/<editorId>.json    an editor's managed setup, the truth every
//                                      window of that editor reads (F13)
//   <store>/locks/setup.lock           one managed setup at a time per store (F14)
//   <store>/setup-journal.json         the setup in flight, for a rollback after
//                                      a crash or reload (F14)

/** Where `editorId`'s managed record lives. */
export function recordPath(storeDir: string, editorId: string): string {
  return path.join(storeDir, "records", `${editorId}.json`);
}

/** What the record file says. "unreadable" means the store cannot answer:
 *  the records folder cannot be listed (absent included, so a store no window
 *  has written a record to yet answers nothing) or the file cannot be read.
 *  A file that is not JSON is "present" with `value` undefined. */
export type RecordRead = { kind: "present"; value: unknown } | { kind: "absent" } | { kind: "unreadable"; why: string };

/** Reads the record file. Synchronous and small, so activation and every sync
 *  trigger read it in the same tick. */
export function readRecordFile(storeDir: string, editorId: string): RecordRead {
  const file = recordPath(storeDir, editorId);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return { kind: "unreadable", why: message(err) };
    }
    // A missing records/ dir (or a missing store) is a store with no record yet:
    // absent. Only a dir that exists and cannot be listed is unreadable.
    try {
      readdirSync(path.dirname(file));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        return { kind: "unreadable", why: message(e) };
      }
    }
    return { kind: "absent" };
  }
  try {
    return { kind: "present", value: JSON.parse(text) as unknown };
  } catch {
    return { kind: "present", value: undefined };
  }
}

/** Writes `record` atomically (tmp + rename), or deletes the file when it is
 *  undefined. */
export async function writeRecordFile(storeDir: string, editorId: string, record: unknown): Promise<void> {
  const file = recordPath(storeDir, editorId);
  await mkdir(path.dirname(file), { recursive: true });
  if (record === undefined) {
    await rm(file, { force: true });
    return;
  }
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(record) + "\n");
  await rename(tmp, file);
}

/** The store-wide lock one managed setup holds from its confirm to its record
 *  write or rollback (F14). */
export function setupLockPath(storeDir: string): string {
  return path.join(storeDir, "locks", "setup.lock");
}

/** A setup in flight: whose, which row, the row's registration before it
 *  (null: none), the setup it replaces (`from`) and the one it starts (`to`). */
export interface SetupJournal {
  editorId: string;
  rowId: string;
  prior: string[] | null;
  from?: { rowId: string; autocomplete: boolean };
  to: { rowId: string; autocomplete: boolean };
  at: string;
  /** Whether the flow had sent `ensure(switch)`: with no `from` and none sent,
   *  the supervisor ran nothing of this setup and a rollback leaves it alone.
   *  Absent reads as true (the rollback still never spawns). */
  ensureSent?: boolean;
}

export function journalPath(storeDir: string): string {
  return path.join(storeDir, "setup-journal.json");
}

function isSetup(v: unknown): v is { rowId: string; autocomplete: boolean } {
  const o = v as { rowId?: unknown; autocomplete?: unknown } | null;
  return typeof o === "object" && o !== null && typeof o.rowId === "string" && typeof o.autocomplete === "boolean";
}

/** The leftover journal, if any. A file that is not a journal reads as
 *  "corrupt": the caller deletes it and says so. */
export async function readJournal(storeDir: string): Promise<SetupJournal | "corrupt" | undefined> {
  let text: string;
  try {
    text = await readFile(journalPath(storeDir), "utf8");
  } catch {
    return undefined;
  }
  try {
    const j = JSON.parse(text) as Partial<SetupJournal> | null;
    if (
      j !== null &&
      typeof j === "object" &&
      typeof j.editorId === "string" &&
      typeof j.rowId === "string" &&
      (j.prior === null || (Array.isArray(j.prior) && j.prior.every((x) => typeof x === "string" && SHA256_RE.test(x)))) &&
      (j.from === undefined || isSetup(j.from)) &&
      isSetup(j.to)
    ) {
      return {
        editorId: j.editorId,
        rowId: j.rowId,
        prior: j.prior === null ? null : [...(j.prior as string[])],
        ...(j.from ? { from: { rowId: j.from.rowId, autocomplete: j.from.autocomplete } } : {}),
        to: { rowId: j.to.rowId, autocomplete: j.to.autocomplete },
        at: typeof j.at === "string" ? j.at : "",
        ...(typeof j.ensureSent === "boolean" ? { ensureSent: j.ensureSent } : {}),
      };
    }
  } catch {
    // falls through
  }
  return "corrupt";
}

/** Writes the journal atomically. Only the setup lock's holder calls it. */
export async function writeJournal(storeDir: string, j: SetupJournal): Promise<void> {
  const file = journalPath(storeDir);
  await mkdir(storeDir, { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(j) + "\n");
  await rename(tmp, file);
}

export async function deleteJournal(storeDir: string): Promise<void> {
  await rm(journalPath(storeDir), { force: true });
}

/** readManifest inside a lock: an unreadable manifest is logged and rethrown. */
async function readManifestOrSay(storeDir: string, what: string, log: (l: string) => void): Promise<Manifest> {
  try {
    return await readManifest(storeDir);
  } catch (err) {
    if (err instanceof ManifestUnreadableError) {
      log(`[store] ${what} refused: ${err.message}`);
    }
    throw err;
  }
}

async function writeManifest(storeDir: string, m: Manifest): Promise<void> {
  const tmp = `${manifestPath(storeDir)}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, JSON.stringify(m, null, 2) + "\n");
  await rename(tmp, manifestPath(storeDir));
}

/** Records that `editorId` uses `rowId` (a catalogue row id) and sets that row's
 *  object list (sha256s; shared runtime and FIM objects included). */
export async function register(storeDir: string, editorId: string, rowId: string, objects: readonly string[], opts: ManifestOpts = {}): Promise<void> {
  for (const o of objects) {
    if (!SHA256_RE.test(o)) {
      throw new Error(`not a sha256: ${JSON.stringify(o)}`);
    }
  }
  await withManifestLock(storeDir, opts, async () => {
    const m = await readManifestOrSay(storeDir, "register", opts.log ?? (() => undefined));
    const prior = m.registrations[editorId]?.rows ?? {};
    m.registrations[editorId] = { rows: { ...prior, [rowId]: [...new Set(objects)] }, at: new Date().toISOString() };
    await writeManifest(storeDir, m);
    opts.log?.(`[store] register ${editorId} ${rowId} (${objects.length} object(s))`);
  });
}

/** Deletes `rowId`'s entry for `editorId`, or the editor's whole registration
 *  when `rowId` is absent (or its last row goes). */
export async function unregister(storeDir: string, editorId: string, rowId?: string, opts: ManifestOpts = {}): Promise<void> {
  await withManifestLock(storeDir, opts, async () => {
    const m = await readManifestOrSay(storeDir, "unregister", opts.log ?? (() => undefined));
    const prior = m.registrations[editorId];
    if (prior === undefined) {
      return;
    }
    const rows = { ...prior.rows };
    if (rowId !== undefined) {
      delete rows[rowId];
    }
    if (rowId === undefined || Object.keys(rows).length === 0) {
      delete m.registrations[editorId];
    } else {
      m.registrations[editorId] = { rows, at: new Date().toISOString() };
    }
    await writeManifest(storeDir, m);
    opts.log?.(`[store] unregister ${editorId} ${rowId ?? "(all)"}`);
  });
}

async function treeBytes(p: string): Promise<number> {
  const s = await lstat(p).catch(() => undefined);
  if (s === undefined) {
    return 0;
  }
  if (!s.isDirectory()) {
    return s.size;
  }
  let total = 0;
  for (const name of await readdir(p).catch(() => [] as string[])) {
    total += await treeBytes(path.join(p, name));
  }
  return total;
}

/**
 * Deletes every object and extracted runtime (keyed by its archive's sha256) that
 * no row of any editor lists, under the manifest lock (C2, C7). A `.partial`
 * goes only when nobody has written it for an hour: a younger one is a download
 * in progress, possibly in another window.
 */
export async function collectGarbage(
  storeDir: string,
  opts: ManifestOpts & { now?: () => number } = {},
): Promise<{ removed: string[]; freedBytes: number }> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? Date.now;
  return withManifestLock(storeDir, opts, async () => {
    const m = await readManifestOrSay(storeDir, "garbage collection", opts.log ?? (() => undefined));
    const keep = new Set(Object.values(m.registrations).flatMap((r) => Object.values(r.rows).flat()));
    const removed: string[] = [];
    let freed = 0;
    for (const sub of ["objects", "runtimes"]) {
      const dir = path.join(storeDir, sub);
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const p = path.join(dir, name);
        const partial = name.endsWith(".partial");
        const sha = partial ? name.slice(0, -".partial".length) : name;
        if (!SHA256_RE.test(sha) || keep.has(sha)) {
          continue;
        }
        if (partial) {
          const s = await stat(p).catch(() => undefined);
          if (s === undefined || now() - s.mtimeMs < PARTIAL_ABANDONED_MS) {
            continue;
          }
        }
        const bytes = await treeBytes(p);
        await rm(p, { recursive: true, force: true });
        removed.push(p);
        freed += bytes;
        log(`[store] removed ${p} (${bytes} bytes)`);
      }
    }
    log(`[store] gc removed ${removed.length} item(s), freed ${freed} bytes`);
    return { removed, freedBytes: freed };
  });
}
