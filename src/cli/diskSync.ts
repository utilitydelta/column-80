/**
 * Reliable on-disk synchronization for the warm pool.
 *
 * The guarantee the CLI promises: an edit, revert, delete, or `git checkout`
 * is visible within ONE query. That is achieved by statting every URI the
 * server has open (plus the query's own target) before each query, never by
 * trusting `git status` (which misses a dirty-then-clean checkout and
 * gitignored generated files) and never by an unfiltered recursive watcher
 * (which exhausts Linux inotify under `node_modules`/`target`).
 *
 * Manifest edits additionally invalidate the compiler-oracle coverage cache and
 * restart the TypeScript program so a `tsconfig.json` change actually changes
 * the project.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { isIgnoredScanDir } from "./ignoreDirs";
import { canonicalRoot } from "./paths";
import { ProjectPool } from "./projectPool";
import { collectTsManifestFiles } from "./tsConfigRefs";
import { collectCSharpManifests } from "./roslynDiscovery";

interface StatRecord {
  mtimeMs: number;
  size: number;
  /** sha1 of the content for files up to HASH_CAP. The mtime+size pair alone
   *  misses a same-length edit whose mtime was restored (`rsync -t`, a tar
   *  extraction, a checkout that keeps timestamps); the hash catches it.
   *  Larger files trade that guarantee for not re-reading megabytes per query. */
  hash?: string;
}

const HASH_CAP = 1024 * 1024;
const TS_FAMILY = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);

const WATCHED_EXTENSIONS: Record<string, readonly string[]> = {
  csharp: [".cs"],
  go: [".go"],
  python: [".py", ".pyi"],
  rust: [".rs"],
};

const WATCH_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "target",
  ".venv",
  "venv",
  "vendor",
  "dist",
  "build",
  "__pycache__",
  "bin",
  "obj",
  ".next",
  "coverage",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  "spikes",
  "scratch",
  "sessions",
]);

const MAX_WATCHED_DIRS = 2000;
const MAX_WATCHED_FILES = 5000;

function manifestFamily(languageId: string): string {
  return TS_FAMILY.has(languageId) ? "typescript" : languageId;
}

/** Bounded snapshot of source files under `projectRoot` for stdio LSP servers
 *  that do not watch unopened files on disk (`gopls`, `pyright`, `rust-analyzer`).
 *  Uses nanosecond stat metadata (zero file reads, zero `fs.watch` / inotify). */
function scanWatchedFiles(projectRoot: string, family: string): Map<string, string> | undefined {
  const exts = WATCHED_EXTENSIONS[family];
  if (exts === undefined) {
    return undefined;
  }
  const out = new Map<string, string>();
  const queue: string[] = [canonicalRoot(projectRoot)];
  let dirsVisited = 0;

  while (queue.length > 0 && dirsVisited < MAX_WATCHED_DIRS && out.size < MAX_WATCHED_FILES) {
    const dir = queue.shift()!;
    dirsVisited += 1;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (isIgnoredScanDir(entry.name, { skipHidden: true }) || WATCH_SKIP_DIRS.has(entry.name.toLowerCase())) {
          continue;
        }
        if (dirsVisited + queue.length < MAX_WATCHED_DIRS) {
          queue.push(path.join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile() || out.size >= MAX_WATCHED_FILES) {
        continue;
      }
      if (!exts.some((ext) => entry.name.endsWith(ext))) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      try {
        const st = fs.statSync(abs, { bigint: true });
        out.set(pathToFileURL(abs).href, `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`);
      } catch {
        // file vanished mid-scan; next query catches it
      }
    }
  }
  return out;
}

export interface SyncResult {
  applied: number;
  closed: number;
  invalidated: number;
}

function statSafe(p: string): StatRecord | undefined {
  try {
    const st = fs.statSync(p);
    let hash: string | undefined;
    if (st.isFile() && st.size <= HASH_CAP) {
      try {
        hash = crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex");
      } catch {
        hash = undefined;
      }
    }
    return { mtimeMs: st.mtimeMs, size: st.size, ...(hash !== undefined ? { hash } : {}) };
  } catch {
    return undefined;
  }
}

function same(a: StatRecord | undefined, b: StatRecord | undefined): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  if (a.mtimeMs !== b.mtimeMs || a.size !== b.size) {
    return false;
  }
  // Both hashed: content is authoritative even when mtime was restored.
  if (a.hash !== undefined && b.hash !== undefined) {
    return a.hash === b.hash;
  }
  return true;
}

function pathFromUri(uri: string): string | undefined {
  if (!uri.startsWith("file:")) {
    return undefined;
  }
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

/** Locate the enclosing `.git` directory (handling nested monorepo packages
 *  and git worktree/submodule `.git` pointer files). */
function findGitDir(startDir: string): string | undefined {
  let dir = canonicalRoot(startDir);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    try {
      const st = fs.statSync(dotGit);
      if (st.isDirectory()) {
        return dotGit;
      }
      if (st.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const m = /^gitdir:\s*(.+)$/m.exec(raw);
        if (m !== null) {
          return path.resolve(dir, m[1].trim());
        }
      }
    } catch {
      // not here; keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

export class DiskSync {
  private readonly statCache = new Map<string, StatRecord>();
  // Keyed per `(family, canonicalProjectRoot)` so sibling project roots and
  // different languages never steal manifest invalidation signals from each
  // other, and newly created or deleted manifests invalidate once primed.
  private readonly manifestSnapshots = new Map<string, Map<string, StatRecord>>();
  // Keyed per `(languageKind, canonicalProjectRoot)` so sibling packages
  // sharing one `.git` directory each observe a checkout/index change instead
  // of one package consuming the signal for the rest.
  private readonly gitStamps = new Map<string, string>();
  // Bounded per-project source-file snapshots for stdio LSP servers (`gopls`,
  // `pyright`, `rust-analyzer`) so edits/creates/deletes in unopened files are
  // forwarded via `workspace/didChangeWatchedFiles` before the next query.
  private readonly watchedSnapshots = new Map<string, Map<string, string>>();

  constructor(private readonly pool: ProjectPool) {}

  /** Seed the git-stamp, manifest-stat, and watched-file baselines when an
   *  extractor starts, so edits occurring between `c80 warm` and the first
   *  query are detected on that very first query rather than silently absorbed
   *  as "first sight". */
  prime(projectRoot: string, languageId: string): void {
    const root = canonicalRoot(projectRoot);
    const family = manifestFamily(languageId);
    const stampKey = `${family}\u0000${root}`;
    if (!this.gitStamps.has(stampKey)) {
      this.gitStamps.set(stampKey, this.readGitStamp(root));
    }
    if (!this.manifestSnapshots.has(stampKey)) {
      this.manifestSnapshots.set(stampKey, this.snapshotManifests(root, family));
    }
    if (!this.watchedSnapshots.has(stampKey)) {
      const snap = scanWatchedFiles(root, family);
      if (snap !== undefined) {
        this.watchedSnapshots.set(stampKey, snap);
      }
    }
  }

  /** Drain every change for this extractor before a query, under its exclusive
   *  lock so a concurrent read never sees a half-applied overlay. */
  async sync(projectRoot: string, languageId: string, extraUris: string[] = []): Promise<SyncResult> {
    const root = canonicalRoot(projectRoot);
    return await this.pool.withWrite(root, languageId, async (handle) => {
      let applied = 0;
      let closed = 0;
      const family = manifestFamily(handle.languageId);
      const tracked = await handle.trackedUris();
      const trackedSet = new Set<string>(tracked);
      const uris = new Set<string>([...tracked, ...extraUris]);

      // A `git checkout` can rewrite files (including >1MB files above
      // HASH_CAP) while keeping or restoring their mtimes. When the enclosing
      // `.git/HEAD` or `.git/index` moved for this extractor, forget its cached
      // stat records and bump disk snapshot versions so every file re-syncs.
      const stampKey = `${family}\u0000${root}`;
      const stamp = this.readGitStamp(root);
      const prevStamp = this.gitStamps.get(stampKey);
      const gitChanged = prevStamp !== undefined && prevStamp !== stamp;
      if (prevStamp !== stamp) {
        this.gitStamps.set(stampKey, stamp);
        if (gitChanged) {
          for (const uri of uris) {
            this.statCache.delete(uri);
          }
          if (handle.invalidateDiskVersions !== undefined) {
            await handle.invalidateDiskVersions();
          }
        }
      }

      for (const uri of uris) {
        const fsPath = pathFromUri(uri);
        if (fsPath === undefined) {
          continue;
        }
        const now = statSafe(fsPath);
        const before = this.statCache.get(uri);
        if (now === undefined) {
          if (before !== undefined || trackedSet.has(uri)) {
            await handle.closeDocument(uri);
            closed += 1;
          }
          this.statCache.delete(uri);
          continue;
        }
        // A URI first seen is established from disk. It is NOT safe to assume
        // it is current: the overlay may have been opened from an earlier disk
        // state (the previous query), and the file may have changed since. An
        // ensureOpen with the disk text makes overlay and disk agree, and a
        // no-op when they already do.
        if (before === undefined) {
          try {
            const text = fs.readFileSync(fsPath, "utf8");
            await handle.ensureOpen(uri, text);
          } catch {
            // unreadable mid-write: leave it for the next query
          }
        } else if (!same(before, now)) {
          try {
            const text = fs.readFileSync(fsPath, "utf8");
            await handle.ensureOpen(uri, text);
            applied += 1;
          } catch {
            // unreadable mid-write: leave the old overlay; next query retries
          }
        }
        this.statCache.set(uri, now);
      }

      let invalidated = 0;
      const prevManifests = this.manifestSnapshots.get(stampKey);
      const nextManifests = this.snapshotManifests(root, family);
      this.manifestSnapshots.set(stampKey, nextManifests);
      if (prevManifests !== undefined) {
        for (const [manifest, now] of nextManifests) {
          const before = prevManifests.get(manifest);
          if (before === undefined || !same(before, now)) {
            invalidated += 1;
          }
        }
        for (const manifest of prevManifests.keys()) {
          if (!nextManifests.has(manifest)) {
            invalidated += 1;
          }
        }
      }

      let restarted = false;
      if (invalidated > 0) {
        this.pool.bumpInvalidations(root, languageId);
        if (TS_FAMILY.has(languageId)) {
          // A tsconfig edit changes the program; restart so the next query
          // sees the new project, not a cached program built from the old one.
          await this.pool.restart(root, languageId);
          for (const uri of uris) {
            this.statCache.delete(uri);
          }
          restarted = true;
        } else if (family === "csharp") {
          // A .sln/.slnx/.csproj/Directory.*.props change alters the Roslyn
          // workspace graph; restart, await readiness, refresh snapshots, and
          // re-open queried URIs under this exclusive write lock.
          await this.pool.restart(root, languageId);
          await this.pool.waitReady(root, languageId, 45_000);
          for (const uri of uris) {
            this.statCache.delete(uri);
          }
          const freshSnap = scanWatchedFiles(root, family);
          if (freshSnap !== undefined) {
            this.watchedSnapshots.set(stampKey, freshSnap);
          }
          const fresh = await this.pool.get(root, languageId);
          for (const uri of extraUris) {
            const fsPath = pathFromUri(uri);
            if (fsPath === undefined) {
              continue;
            }
            const now = statSafe(fsPath);
            if (now !== undefined) {
              try {
                await fresh.ensureOpen(uri, fs.readFileSync(fsPath, "utf8"));
                this.statCache.set(uri, now);
              } catch {
                // best effort; next query retries
              }
            }
          }
          restarted = true;
        }
      }

      // Forward untracked source-file creates, edits, and deletes to stdio LSP
      // servers so whole-project queries (`c80 callers`) never read stale
      // indexes on sibling files that were never opened via `didOpen`.
      if (!restarted && handle.notifyWatchedFiles !== undefined) {
        const currentSnap = scanWatchedFiles(root, family);
        if (currentSnap !== undefined) {
          const prevSnap = this.watchedSnapshots.get(stampKey);
          this.watchedSnapshots.set(stampKey, currentSnap);
          if (prevSnap !== undefined) {
            let newGoPackageDir = false;
            let prevGoDirs: Set<string> | undefined;
            if (family === "go") {
              prevGoDirs = new Set<string>();
              for (const prevUri of prevSnap.keys()) {
                const prevPath = pathFromUri(prevUri);
                if (prevPath !== undefined) {
                  prevGoDirs.add(path.dirname(prevPath));
                }
              }
            }
            const changes: Array<{ uri: string; type: 1 | 2 | 3 }> = [];
            for (const [uri, fileStamp] of currentSnap) {
              const old = prevSnap.get(uri);
              if (old === undefined) {
                changes.push({ uri, type: 1 });
                if (prevGoDirs !== undefined) {
                  const fsPath = pathFromUri(uri);
                  if (fsPath !== undefined && !prevGoDirs.has(path.dirname(fsPath))) {
                    newGoPackageDir = true;
                  }
                }
              } else if ((old !== fileStamp || gitChanged) && !trackedSet.has(uri)) {
                changes.push({ uri, type: 2 });
              }
            }
            for (const uri of prevSnap.keys()) {
              if (!currentSnap.has(uri)) {
                // Only emit `type: 3` (Deleted) when the file is actually gone
                // from disk: a repo exceeding `MAX_WATCHED_FILES` can drop
                // existing untouched files past the scan cap without deleting them.
                const fsPath = pathFromUri(uri);
                if (fsPath !== undefined) {
                  try {
                    if (fs.existsSync(fsPath)) {
                      continue;
                    }
                  } catch {
                    // stat error: fall through and treat as gone
                  }
                }
                changes.push({ uri, type: 3 });
              }
            }
            if (newGoPackageDir) {
              // gopls does not add previously-unseen package directories to its
              // workspace package graph via `workspace/didChangeWatchedFiles`
              // alone; restart only when a new Go package directory appears and
              // await readiness so the following query never sees a cold server.
              await this.pool.restart(root, languageId);
              await this.pool.waitReady(root, languageId, 45_000);
              for (const uri of uris) {
                this.statCache.delete(uri);
              }
              const fresh = await this.pool.get(root, languageId);
              for (const uri of extraUris) {
                const fsPath = pathFromUri(uri);
                if (fsPath === undefined) {
                  continue;
                }
                const now = statSafe(fsPath);
                if (now !== undefined) {
                  try {
                    await fresh.ensureOpen(uri, fs.readFileSync(fsPath, "utf8"));
                    this.statCache.set(uri, now);
                  } catch {
                    // best effort; next query retries
                  }
                }
              }
            } else if (changes.length > 0) {
              await handle.notifyWatchedFiles(changes);
            }
          }
        }
      }
      return { applied, closed, invalidated };
    });
  }

  private snapshotManifests(root: string, family: string): Map<string, StatRecord> {
    const snap = new Map<string, StatRecord>();
    for (const manifest of this.manifestsFor(root, family)) {
      const now = statSafe(manifest);
      if (now !== undefined) {
        snap.set(manifest, now);
      }
    }
    return snap;
  }

  private readGitStamp(projectRoot: string): string {
    const gitDir = findGitDir(projectRoot);
    if (gitDir === undefined) {
      return "";
    }
    const head = statSafe(path.join(gitDir, "HEAD"));
    const index = statSafe(path.join(gitDir, "index"));
    return `${head?.mtimeMs ?? 0}:${head?.size ?? 0}:${head?.hash ?? ""}|${index?.mtimeMs ?? 0}:${index?.size ?? 0}:${index?.hash ?? ""}`;
  }

  private manifestsFor(projectRoot: string, family: string): string[] {
    switch (family) {
      case "typescript":
        return collectTsManifestFiles(projectRoot);
      case "rust":
        return [path.join(projectRoot, "Cargo.toml")];
      case "go":
        return [path.join(projectRoot, "go.mod")];
      case "python":
        return ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"].map((name) =>
          path.join(projectRoot, name),
        );
      case "csharp":
        return collectCSharpManifests(projectRoot, WATCH_SKIP_DIRS, 4);
      default:
        return [];
    }
  }
}
