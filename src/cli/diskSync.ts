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

export interface SyncResult {
  applied: number;
  closed: number;
  invalidated: number;
}

const MANIFESTS = ["tsconfig.json", "Cargo.toml", "go.mod", "pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"];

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

export class DiskSync {
  private readonly statCache = new Map<string, StatRecord>();
  private readonly manifestCache = new Map<string, StatRecord>();
  private gitStamp = "";

  constructor(private readonly pool: ProjectPool) {}

  /** Drain every change for this extractor before a query, under its exclusive
   *  lock so a concurrent read never sees a half-applied overlay. */
  async sync(projectRoot: string, languageId: string, extraUris: string[] = []): Promise<SyncResult> {
    return await this.pool.withWrite(projectRoot, languageId, async (handle) => {
      let applied = 0;
      let closed = 0;
      const tracked = await handle.trackedUris();
      const uris = new Set<string>([...tracked, ...extraUris]);

      // A `git checkout` can rewrite files while keeping (or restoring) their
      // mtimes. When the git stamp moved, forget the stat records so every
      // tracked URI is re-established from disk below.
      const stamp = this.readGitStamp(projectRoot);
      if (stamp !== this.gitStamp) {
        this.gitStamp = stamp;
        for (const uri of uris) {
          this.statCache.delete(uri);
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

      // `.git/HEAD` / `.git/index` are the checkout signal; the stamp above
      // already forced a re-establish when it moved.

      let invalidated = 0;
      for (const manifest of this.manifestsFor(projectRoot)) {
        const now = statSafe(manifest);
        const before = this.manifestCache.get(manifest);
        if (before !== undefined && !same(before, now)) {
          invalidated += 1;
        }
        if (now === undefined) {
          this.manifestCache.delete(manifest);
        } else {
          this.manifestCache.set(manifest, now);
        }
      }
      if (invalidated > 0) {
        this.pool.bumpInvalidations(projectRoot, languageId);
        if (languageId === "typescript" || languageId === "javascript") {
          // A tsconfig edit changes the program; restart so the next query
          // sees the new project, not a cached program built from the old one.
          await this.pool.restart(projectRoot, languageId);
        }
      }
      return { applied, closed, invalidated };
    });
  }

  private readGitStamp(projectRoot: string): string {
    const head = statSafe(path.join(projectRoot, ".git", "HEAD"));
    const index = statSafe(path.join(projectRoot, ".git", "index"));
    return `${head?.mtimeMs ?? 0}:${head?.size ?? 0}|${index?.mtimeMs ?? 0}:${index?.size ?? 0}`;
  }

  private manifestsFor(projectRoot: string): string[] {
    const out = MANIFESTS.map((name) => path.join(projectRoot, name));
    try {
      for (const entry of fs.readdirSync(projectRoot)) {
        if (entry.toLowerCase().endsWith(".csproj")) {
          out.push(path.join(projectRoot, entry));
        }
      }
    } catch {
      // unreadable root: the named manifests still get statted (and miss)
    }
    return out;
  }
}
