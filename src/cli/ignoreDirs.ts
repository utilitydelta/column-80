/**
 * Zero-dependency directory ignore classifiers shared across CLI walkers.
 *
 * Keeps two distinct profiles so workspace-ownership checks never reject real
 * `src/bin/` or TS project-reference `dist/` directories, while recursive
 * scanners skip build outputs, caches, and mirror directories uniformly.
 */

const WORKSPACE_DEP_DIRS = new Set([
  ".git",
  ".cargo",
  "target",
  "node_modules",
  "vendor",
  ".venv",
  "venv",
  "site-packages",
  "dist-packages",
  "__pycache__",
  ".tox",
  ".nox",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "obj",
  ".vs",
  ".next",
  ".nuxt",
  ".turbo",
]);

const SCAN_ONLY_IGNORED_DIRS = new Set([
  "bin",
  "dist",
  "build",
  "out",
  "coverage",
  "htmlcov",
  ".svelte-kit",
]);

/** True for VCS, dependency, cache, and build-artifact mirror directory names
 *  that are never workspace-owned source. Intentionally excludes `bin`, `dist`,
 *  and `build` so `src/bin/` and TS project-reference `dist/` remain owned. */
export function isIgnoredWorkspaceDepDir(seg: string): boolean {
  const lower = seg.toLowerCase();
  if (WORKSPACE_DEP_DIRS.has(lower)) {
    return true;
  }
  return (
    lower.startsWith("target-") ||
    lower.startsWith(".venv-") ||
    lower.startsWith("venv-") ||
    lower.endsWith(".egg-info")
  );
}

/** True for directories that recursive CLI scanners should never crawl or
 *  surface: everything matched by `isIgnoredWorkspaceDepDir`, plus generated
 *  output/cache dirs and (when `opts.skipHidden === true`) any dot-directory. */
export function isIgnoredScanDir(seg: string, opts?: { skipHidden?: boolean }): boolean {
  if (opts?.skipHidden === true && seg.startsWith(".")) {
    return true;
  }
  const lower = seg.toLowerCase();
  return isIgnoredWorkspaceDepDir(lower) || SCAN_ONLY_IGNORED_DIRS.has(lower);
}
