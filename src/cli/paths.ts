/**
 * The per-repository runtime paths shared by `c80` and `c80d`.
 *
 * macOS correctness: every root is canonicalized before hashing, so `/var/…`
 * and `/private/var/…` name the same daemon. The runtime dir is `0700` and the
 * socket filename is 16 hex chars, keeping the whole `sun_path` well under the
 * 104-byte macOS / 108-byte Linux kernel limits even under a long temp path.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

function uid(): string {
  return typeof process.getuid === "function" ? String(process.getuid()) : "user";
}

/** The socket/lock base. `C80_RUNTIME_DIR` overrides it; the dir is created
 *  `0700` and canonicalized so two spellings of the same path agree. */
export function runtimeDir(): string {
  const override = process.env.C80_RUNTIME_DIR;
  const dir = override && override.length > 0 ? override : path.join(os.tmpdir(), `c80-${uid()}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // A directory on a filesystem without modes: the hash-stable name is still
    // what isolates it.
  }
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** `sha256(realpath(repoRoot))` truncated to 16 hex chars. */
export function repoKey(repoRoot: string): string {
  let canonical = repoRoot;
  try {
    canonical = fs.realpathSync(repoRoot);
  } catch {
    canonical = path.resolve(repoRoot);
  }
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

const MAX_SOCKET_BYTES = 100;

/** The directory a root's socket/lock live in. Normally the runtime dir; when
 *  a user-supplied `C80_RUNTIME_DIR` is long enough that `${dir}/${hash}.sock`
 *  would breach the kernel's `sun_path` limit (104 macOS / 108 Linux), fall
 *  back to a short base under the system temp dir keyed by a hash of that
 *  runtime dir. Isolation survives (different runtime dirs hash differently);
 *  the socket stays under 100 bytes. */
function baseDirFor(repoRoot: string): string {
  const base = runtimeDir();
  if (process.platform === "win32") {
    return base;
  }
  const candidate = path.join(base, `${repoKey(repoRoot)}.sock`);
  if (Buffer.byteLength(candidate) < MAX_SOCKET_BYTES) {
    return base;
  }
  const short = path.join(
    os.tmpdir(),
    `c80-${uid()}-${crypto.createHash("sha256").update(base).digest("hex").slice(0, 8)}`,
  );
  fs.mkdirSync(short, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(short, 0o700);
  } catch {
    // best effort
  }
  return fs.realpathSync(short);
}

export function socketPathFor(repoRoot: string): string {
  const key = repoKey(repoRoot);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\c80d-${uid()}-${key}`;
  }
  return path.join(baseDirFor(repoRoot), `${key}.sock`);
}

export function lockPathFor(repoRoot: string): string {
  return path.join(baseDirFor(repoRoot), `${repoKey(repoRoot)}.lock`);
}

/** Canonical absolute repo root, or the resolved path when it is gone. */
export function canonicalRoot(root: string): string {
  try {
    return fs.realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}
