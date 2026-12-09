/**
 * Pure headless callee reach resolver: walks candidate identifier positions in
 * a function body and asks an injected definition provider where each name is
 * defined, classifying each hit relative to the function and workspace.
 *
 * Pure over injected `{ definition, readLines, isInWorkspace }` dependencies
 * (no `vscode`, no direct filesystem I/O): every query fails alone so one
 * unresolvable identifier never discards the remaining facts, and the wall-
 * clock / hop caps bound latency deterministically.
 */
import * as path from "path";
import { fileURLToPath } from "url";
import type { DefinitionLocation, SourceCursor } from "./extraction";
import { calleeDoc } from "./criticizeFix";
import type { CriticizeLang } from "./criticizeLang";
import { REACH_QUERY_CAP, type ReachFact, type ReachQuery, type ReachWhere } from "./criticizeReach";

/** Default wall-clock budget for one reach pass (ms). */
export const REACH_BUDGET_MS = 4000;

export interface ReachResolverDeps {
  /** Resolve the definition of an identifier at a 0-based LSP cursor. */
  definition(cursor: SourceCursor): Promise<DefinitionLocation | undefined>;
  /** Read a file's lines by filesystem path, or undefined when unreadable. */
  readLines(filePath: string): readonly string[] | undefined;
  /** Strict workspace boundary check (canonical path inside canonical root). */
  isInWorkspace(filePath: string): boolean;
  /** Convert a `file:` URI to a canonical filesystem path. */
  uriToPath?(uri: string): string | undefined;
  /** Optional workspace-relative label for `ReachFact.definedIn`. */
  workspaceRelative?(filePath: string): string;
  /** Optional clock for deterministic budget testing. */
  now?(): number;
  /** Optional diagnostic log sink. */
  log?(line: string): void;
}

export interface ReachResolveInput {
  fileUri: string;
  filePath: string;
  queries: readonly ReachQuery[];
  /** 1-based inclusive line span of the function under inspection. */
  fnRange: { from: number; to: number };
  lang: CriticizeLang;
  /** Maximum number of definition hops to attempt (defaults to REACH_QUERY_CAP). */
  maxHops?: number;
  /** Wall-clock budget in ms (defaults to REACH_BUDGET_MS). */
  budgetMs?: number;
}

export interface ResolvedReachFact extends ReachFact {
  /** Resolved filesystem path of the definition target, when known. */
  targetFile?: string;
  /** 1-based declaration line of the definition target, when known. */
  targetLine?: number;
  /** True when the server returned a degenerate `(0,0)-(0,0)` jump (typical of
   *  module/file-level definitions such as Python `import utils`). */
  targetIsZeroRange?: boolean;
}

/** One direct workspace callee contract surfaced by `c80 callers --reach`. */
export interface ReachEntry {
  name: string;
  file: string;
  line: number;
  signature: string;
}

function defaultUriToPath(uri: string): string | undefined {
  if (!uri.startsWith("file:")) {
    return undefined;
  }
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function signatureContainsIdent(signature: string, name: string): boolean {
  if (name === "") {
    return false;
  }
  const re = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegex(name)}(?![A-Za-z0-9_$])`);
  return re.test(signature);
}

/** True when `targetFile` is a module file whose stem (or package dir for
 *  `__init__.py` / `mod.rs` / `index.ts`) matches `name`. */
function matchesModuleFileName(targetFile: string, name: string): boolean {
  const base = path.basename(targetFile);
  const stem = base.replace(/\.[^.]+$/, "");
  if (stem === name) {
    return true;
  }
  if (stem === "__init__" || stem === "mod" || stem === "index") {
    return path.basename(path.dirname(targetFile)) === name;
  }
  return false;
}

/** Reject comments, attributes, module/package headers, and import statements
 *  so `--reach` reports actual callee declarations — while preserving method
 *  declarations named `from(...)`, `use(...)`, `import(...)`, etc. */
function isCalleeDeclarationLine(signature: string | undefined, lang: CriticizeLang): boolean {
  const line = (signature ?? "").trim();
  if (line === "") {
    return false;
  }
  // Comments, doc comments, block comment continuations, and Rust attributes.
  if (/^(?:\/\/|\/\*|\*|#!?\[)/.test(line)) {
    return false;
  }
  if (lang.lineComment === "#" && line.startsWith("#")) {
    return false;
  }
  // Go quoted import specs inside `import (...)` blocks: `"pkg"`, `_ "pkg"`,
  // `. "pkg"`, `alias "pkg"` (both double-quoted and raw backtick strings).
  if (/^(?:(?:[A-Za-z_][A-Za-z0-9_]*|\.)\s+)?(?:"[^"]*"|`[^`]*`)(?:\s*\/\/.*)?$/.test(line)) {
    return false;
  }
  // Rust / visibility-prefixed module & use declarations (allow `use(...)` / `mod(...)`).
  if (/^(?:pub(?:\s*\([^)]*\))?\s+)?(?:mod|use)\s+(?![(<])/.test(line)) {
    return false;
  }
  // Package / namespace / module headers (allow `module(...)` / `package(...)`).
  if (/^(?:export\s+|declare\s+)?(?:namespace|package|module)\s+(?![(<])/.test(line)) {
    return false;
  }
  // Import statements (Go `import (`, TS/JS/Py `import ...`, `export import ...`,
  // Python `from pkg import ...`), while allowing methods like `from(x)` / `import(x)`.
  if (/^(?:export\s+)?import\s+(?![(<])/.test(line) || /^import\s*\(\s*(?:\/\/.*)?$/.test(line)) {
    return false;
  }
  if (/^from\s+(?:\.+|[A-Za-z_][A-Za-z0-9_.]*)\s+import\b/.test(line)) {
    return false;
  }
  return true;
}

/**
 * Resolve each candidate identifier query within hop and wall-clock bounds.
 *
 * Each query fails independently: a rejected definition request records
 * `where: "unresolved"` without aborting the remaining queries.
 */
export async function resolveReachFacts(
  input: ReachResolveInput,
  deps: ReachResolverDeps,
): Promise<readonly ResolvedReachFact[]> {
  const now = deps.now ?? Date.now;
  const uriToPath = deps.uriToPath ?? defaultUriToPath;
  const budgetMs = input.budgetMs ?? REACH_BUDGET_MS;
  const maxHops = Math.max(0, input.maxHops ?? REACH_QUERY_CAP);
  const deadline = now() + budgetMs;
  const out: ResolvedReachFact[] = [];
  let ranOut = false;

  const limit = Math.min(input.queries.length, maxHops);
  for (let i = 0; i < limit; i++) {
    if (now() > deadline) {
      ranOut = true;
      break;
    }
    const query = input.queries[i];
    let def: DefinitionLocation | undefined;
    try {
      def = await deps.definition({
        uri: input.fileUri,
        line: query.line - 1,
        character: query.character,
      });
    } catch (err) {
      deps.log?.(`reach: ${query.name} did not resolve (${String(err).split("\n")[0]})`);
      out.push({ name: query.name, line: query.line, where: "unresolved" });
      continue;
    }

    if (def === undefined) {
      out.push({ name: query.name, line: query.line, where: "unresolved" });
      continue;
    }

    const targetPath = uriToPath(def.uri);
    if (targetPath === undefined) {
      out.push({ name: query.name, line: query.line, where: "unresolved" });
      continue;
    }

    const sameFile = targetPath === input.filePath;
    const targetLine = def.range.startLine + 1;
    let where: ReachWhere;
    if (sameFile && targetLine >= input.fnRange.from && targetLine <= input.fnRange.to) {
      where = "this-function";
    } else if (sameFile) {
      where = "this-file";
    } else if (deps.isInWorkspace(targetPath)) {
      where = "this-workspace";
    } else {
      where = "external";
    }

    // Declaration line from source rather than hover prose, which varies across servers.
    const source = deps.readLines(targetPath);
    const signature = (source?.[def.range.startLine] ?? "").trim();
    const doc = source === undefined ? "" : calleeDoc(source, def.range.startLine, query.name, input.lang);

    const targetIsZeroRange =
      def.range.startLine === 0 &&
      def.range.startCharacter === 0 &&
      def.range.endLine === 0 &&
      def.range.endCharacter === 0;

    out.push({
      name: query.name,
      line: query.line,
      where,
      targetFile: targetPath,
      targetLine,
      ...(targetIsZeroRange ? { targetIsZeroRange: true } : {}),
      ...(signature === "" ? {} : { signature }),
      ...(where === "this-workspace" && deps.workspaceRelative !== undefined
        ? { definedIn: deps.workspaceRelative(targetPath) }
        : {}),
      ...(doc.trim() === "" ? {} : { doc }),
    });
  }

  if (ranOut) {
    deps.log?.(`reach: ${budgetMs}ms budget expired after ${out.length} of ${limit} queries`);
  }
  return out;
}

/**
 * Resolve direct workspace callees outside the target function itself,
 * deterministically deduplicated by `(file, line)` and strictly gated by
 * `deps.isInWorkspace`.
 */
export async function resolveWorkspaceReach(
  input: ReachResolveInput,
  deps: ReachResolverDeps,
): Promise<ReachEntry[]> {
  const facts = await resolveReachFacts(input, deps);
  const seen = new Map<string, { index: number; matchesName: boolean }>();
  const entries: ReachEntry[] = [];
  for (const fact of facts) {
    if (fact.where !== "this-file" && fact.where !== "this-workspace") {
      continue;
    }
    if (fact.targetFile === undefined || fact.targetLine === undefined) {
      continue;
    }
    if (!deps.isInWorkspace(fact.targetFile)) {
      continue;
    }
    if (!isCalleeDeclarationLine(fact.signature, input.lang)) {
      continue;
    }
    const sig = fact.signature!.trim();
    const matchesName = signatureContainsIdent(sig, fact.name);
    // Reject module-top definition jumps (e.g. Python `utils` resolving to line 1
    // of `utils.py` whose text is `def scale(...)`) so module prefixes neither
    // emit bogus entries nor shadow real callees at line 1 of the module.
    if (
      fact.targetLine === 1 &&
      fact.targetFile !== input.filePath &&
      !matchesName &&
      (fact.targetIsZeroRange === true || matchesModuleFileName(fact.targetFile, fact.name))
    ) {
      continue;
    }
    const key = `${fact.targetFile}\u0000${fact.targetLine}`;
    const existing = seen.get(key);
    if (existing !== undefined) {
      if (!existing.matchesName && matchesName) {
        entries[existing.index] = {
          name: fact.name,
          file: fact.targetFile,
          line: fact.targetLine,
          signature: sig,
        };
        existing.matchesName = true;
      }
      continue;
    }
    seen.set(key, { index: entries.length, matchesName });
    entries.push({
      name: fact.name,
      file: fact.targetFile,
      line: fact.targetLine,
      signature: sig,
    });
  }
  return entries;
}
