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
import { fileURLToPath } from "url";
import { canonicalRoot } from "./paths";
import { ProjectPool } from "./projectPool";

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

function manifestFamily(languageId: string): string {
  return TS_FAMILY.has(languageId) ? "typescript" : languageId;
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
  private readonly manifestCache = new Map<string, StatRecord>();
  // Keyed per `(languageKind, canonicalProjectRoot)` so sibling packages
  // sharing one `.git` directory each observe a checkout/index change instead
  // of one package consuming the signal for the rest.
  private readonly gitStamps = new Map<string, string>();

  constructor(private readonly pool: ProjectPool) {}

  /** Seed the git-stamp and manifest-stat baselines when an extractor starts,
   *  so a manifest edit or `git checkout` occurring between `c80 warm` and the
   *  first query is detected on that very first query rather than silently
   *  absorbed as "first sight". */
  prime(projectRoot: string, languageId: string): void {
    const root = canonicalRoot(projectRoot);
    const family = manifestFamily(languageId);
    const stampKey = `${family}\u0000${root}`;
    if (!this.gitStamps.has(stampKey)) {
      this.gitStamps.set(stampKey, this.readGitStamp(root));
    }
    for (const manifest of this.manifestsFor(root, family)) {
      const mKey = `${family}\u0000${manifest}`;
      if (!this.manifestCache.has(mKey)) {
        const now = statSafe(manifest);
        if (now !== undefined) {
          this.manifestCache.set(mKey, now);
        }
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
      const uris = new Set<string>([...tracked, ...extraUris]);

      // A `git checkout` can rewrite files (including >1MB files above
      // HASH_CAP) while keeping or restoring their mtimes. When the enclosing
      // `.git/HEAD` or `.git/index` moved for this extractor, forget its cached
      // stat records and bump disk snapshot versions so every file re-syncs.
      const stampKey = `${family}\u0000${root}`;
      const stamp = this.readGitStamp(root);
      const prevStamp = this.gitStamps.get(stampKey);
      if (prevStamp !== stamp) {
        this.gitStamps.set(stampKey, stamp);
        if (prevStamp !== undefined) {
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
          if (before !== undefined || tracked.includes(uri)) {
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
      for (const manifest of this.manifestsFor(root, family)) {
        const mKey = `${family}\u0000${manifest}`;
        const now = statSafe(manifest);
        const before = this.manifestCache.get(mKey);
        if (before !== undefined && !same(before, now)) {
          invalidated += 1;
        }
        if (now === undefined) {
          this.manifestCache.delete(mKey);
        } else {
          this.manifestCache.set(mKey, now);
        }
      }
      if (invalidated > 0) {
        this.pool.bumpInvalidations(root, languageId);
        if (TS_FAMILY.has(languageId)) {
          // A tsconfig edit changes the program; restart so the next query
          // sees the new project, not a cached program built from the old one.
          await this.pool.restart(root, languageId);
          for (const uri of uris) {
            this.statCache.delete(uri);
          }
        }
      }
      return { applied, closed, invalidated };
    });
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
        return [path.join(projectRoot, "tsconfig.json")];
      case "rust":
        return [path.join(projectRoot, "Cargo.toml")];
      case "go":
        return [path.join(projectRoot, "go.mod")];
      case "python":
        return ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"].map((name) =>
          path.join(projectRoot, name),
        );
      case "csharp": {
        const out: string[] = [];
        try {
          for (const entry of fs.readdirSync(projectRoot)) {
            if (entry.toLowerCase().endsWith(".csproj")) {
              out.push(path.join(projectRoot, entry));
            }
          }
        } catch {
          // unreadable root
        }
        return out;
      }
      default:
        return [];
    }
  }
}
