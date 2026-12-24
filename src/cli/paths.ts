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

function ensureSafeOwnedDir(dir: string): void {
  // Strip any trailing slash before lstatSync: on POSIX, `lstat("/link/")`
  // follows the symlink instead of inspecting the link itself.
  const target = path.resolve(dir);
  if (process.platform !== "win32") {
    let existing: fs.Stats | undefined;
    try {
      existing = fs.lstatSync(target);
    } catch {
      existing = undefined;
    }
    if (existing !== undefined) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error(`unsafe runtime directory (symlink or non-directory): ${target}`);
      }
      if (typeof process.getuid === "function" && existing.uid !== process.getuid()) {
        throw new Error(`unsafe runtime directory (not owned by current user): ${target}`);
      }
    }
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`unsafe runtime directory (symlink or non-directory): ${target}`);
    }
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error(`unsafe runtime directory (not owned by current user): ${target}`);
    }
    try {
      fs.chmodSync(target, 0o700);
    } catch {
      // A directory on a filesystem without POSIX modes: ownership was checked above.
    }
  }
}

/** The socket/lock base. `C80_RUNTIME_DIR` overrides it; the dir is created
 *  `0700`, verified not to be a symlink or foreign-owned on POSIX, and
 *  canonicalized so two spellings of the same path agree. */
export function runtimeDir(): string {
  const override = process.env.C80_RUNTIME_DIR;
  const dir = override && override.length > 0 ? override : path.join(os.tmpdir(), `c80-${uid()}`);
  ensureSafeOwnedDir(dir);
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
  ensureSafeOwnedDir(short);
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

/** Strict canonical path-boundary check. Trailing `path.sep` prevents sibling
 *  prefix collisions such as `/tmp/ws` matching `/tmp/ws-external/file.ts`. */
export function isInsideWorkspace(candidatePath: string, canonicalWorkspaceRoot: string): boolean {
  const realCandidate = canonicalRoot(candidatePath);
  const realRoot = canonicalRoot(canonicalWorkspaceRoot);
  return realCandidate === realRoot || realCandidate.startsWith(`${realRoot}${path.sep}`);
}

export type ExplicitRootValidation =
  | { ok: true; canonical: string }
  | { ok: false; code: "not-found"; message: string };

/** Validate an explicit `--root <dir>` path up front before resolving relative
 *  targets or spawning a daemon, so unmounted sandbox paths report the missing
 *  root directly instead of downstream target or manifest errors. */
export function validateExplicitRoot(rawRoot: string, cwd?: string): ExplicitRootValidation {
  if (rawRoot.trim().length === 0) {
    return {
      ok: false,
      code: "not-found",
      message: `root directory not found: ${rawRoot} (resolved: ; check path or sandbox mount)`,
    };
  }
  const resolved = path.resolve(cwd ?? process.cwd(), rawRoot);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    return {
      ok: false,
      code: "not-found",
      message: `root directory not found: ${rawRoot} (resolved: ${resolved}; check path or sandbox mount)`,
    };
  }
  if (!st.isDirectory()) {
    return {
      ok: false,
      code: "not-found",
      message: `root path is not a directory: ${rawRoot} (resolved: ${resolved})`,
    };
  }
  return { ok: true, canonical: canonicalRoot(resolved) };
}

/** Resolve a user-supplied file argument against `cwd` and an optional
 *  explicit `--root`. When `--root` is given, a relative path prefers `cwd`
 *  only if it resolves inside `--root` and exists there (e.g. running from a
 *  subdirectory of `--root`); otherwise `--root` wins unconditionally so a
 *  missing path never silently falls back to an unrelated `cwd` repo. */
export function resolveCommandFilePath(rawFile: string, cwd: string, explicitRoot?: string): string {
  if (path.isAbsolute(rawFile)) {
    return canonicalRoot(rawFile);
  }
  const fromCwd = path.resolve(cwd, rawFile);
  if (explicitRoot !== undefined) {
    const canonExplicit = canonicalRoot(explicitRoot);
    const canonFromCwd = canonicalRoot(fromCwd);
    const insideExplicit =
      canonFromCwd === canonExplicit || canonFromCwd.startsWith(`${canonExplicit}${path.sep}`);
    if (insideExplicit && fs.existsSync(fromCwd)) {
      return canonFromCwd;
    }
    return canonicalRoot(path.resolve(canonExplicit, rawFile));
  }
  return canonicalRoot(fromCwd);
}

/** Enclosing git repository root (directory containing `.git` dir or worktree
 *  file) walking upward from `startPath`, else `canonicalRoot(fallback)`.
 *  Ensures commands invoked from nested subdirectories share one `c80d`. */
export function repoRootFor(startPath: string, fallback = startPath): string {
  let start = canonicalRoot(startPath);
  try {
    if (fs.statSync(start).isFile()) {
      start = path.dirname(start);
    }
  } catch {
    // non-existent path: walk from its resolved path
  }
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      return canonicalRoot(dir);
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return canonicalRoot(fallback);
    }
    dir = parent;
  }
}
