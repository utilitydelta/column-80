/**
 * `c80 skill` — prints or installs the drop-in `SKILL.md` and 2-line
 * `AGENTS.md` / `CLAUDE.md` pointer so coding agents can configure themselves
 * without touching the daemon.
 *
 * `SKILL_MARKDOWN` is pinned byte-for-byte against
 * `docs/c80-cli/SKILL-template.md` by `test/c80-release-skill.test.cjs`.
 */
import * as fs from "fs";
import * as path from "path";
import { C80_VERSION } from "../version";
import { CliEnvelope, EXIT_OK, EXIT_REFUSAL } from "../protocol";

export type SkillMode = "print" | "pointer" | "install";
export type SkillInstallTarget = "auto" | "all" | "claude" | "agents";

export interface SkillResult {
  version: string;
  skillMarkdown: string;
  agentsPointer: string;
  written?: string[];
}

export interface SkillOutcome {
  exitCode: number;
  envelope: CliEnvelope<SkillResult>;
  text: string;
}

export interface SkillOptions {
  mode: SkillMode;
  target: SkillInstallTarget;
  dir?: string;
  env?: NodeJS.ProcessEnv;
  processStartMs?: number;
}

const MAX_SYMLINK_HOPS = 16;

const CLAUDE_ENV_VARS = ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CLAUDECODE"] as const;
const AGENTS_ENV_VARS = ["ANTIGRAVITY_CONVERSATION_ID", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID"] as const;

export const AGENTS_POINTER = [
  "- On multi-file tasks, unknown filepaths, large files (>500 lines), or cross-file types, prefer `c80` over `Read`/`grep`/`sed` (pass `--actor <id>` for stats attribution): locate symbols with `c80 find <Symbol...>`, batch types with `c80 shape <Type...> --lang <lang>`, orient with `c80 outline <file|dir> --match <re>` (or `--all`), read with `c80 body <target...> --with-imports`, or pack context with `c80 pack <file>::<fn> --with-imports`.",
  "- On cross-file refactors, name collisions, or struct-field renames (skip trivial 1-file unique-name edits), use `c80 callers <target...> --usages [--context <n>] [--no-tests] [--reach]` or `c80 refs <target...> [--context <n>] [--no-tests]` (edit straight from verbatim windows; check `provenZero` & inactive `#[cfg]`), then run `c80 verify <file> --remediate`.",
].join("\n");

export const SKILL_MARKDOWN =
  [
    "---",
    "name: c80",
    "description: Local compiler-backed LSP CLI for zero-filepath discovery, multi-file refactors, large files (>500L), and cross-file types (`c80 find`, `shape`, `outline`, `body --with-imports`, `pack`, `callers --usages`, `refs`, `verify --remediate`, `stats`) backed by the local `c80d` daemon.",
    "---",
    "",
    "# `c80` Local Semantic Tooling",
    "",
    "`c80` queries real language servers (`rust-analyzer`, `gopls`, TypeScript/JS, `pyright`, C# Roslyn) through a warm local daemon (`c80d`) with zero VS Code dependency and zero telemetry. Full flag details live in `docs/c80-cli/README.md`.",
    "",
    "## When to Use `c80` (and When to Skip It)",
    "",
    "Use `c80` ahead of `Read`, `grep`, and `sed` when:",
    "- **Unknown file paths or multi-symbol discovery:** batch `c80 find <Symbol...>`.",
    "- **2+ cross-file or external types:** batch `c80 shape TypeA TypeB --lang <lang>`.",
    "- **Large files (`>500` lines) or directories:** run `c80 outline <file|dir> --match <re>` (or `--all` / `--exported --depth 1`).",
    "- **Editing unopened functions:** use `c80 body <target...> --with-imports` or `c80 pack <file>::<fn> --with-imports`.",
    "- **Cross-file callers, colliding names, or field renames:** run `c80 callers --usages` or `c80 refs` (includes `definitionWindow`), edit straight from verbatim windows, and skip duplicate confirmation `grep` when clean.",
    "",
    "Skip `c80` and use plain `rg`/`grep` for trivial 1-file unique-name edits, literal strings, error messages, configs, or proto files.",
    "",
    "## Commands",
    "",
    "All workspace-scoped verbs accept `--root <dir>` and short `--lang` aliases (`rs`, `ts`, `js`, `go`, `py`, `cs`). Recorded commands accept `--actor <id>` for per-agent `c80 stats` attribution (do not prefix shell commands with env vars). Shell-safe defaults stay below 10 KB (`--budget 2000` on `find`/`outline`/`pack`/`callers`/`refs`, `2200` on `shape`/`body`; `--budget 0` is an explicit unlimited escape hatch).",
    "",
    "### `c80 find` — Workspace Symbol Discovery",
    "```bash",
    "c80 find <query...> [--lang <id>] [--kind <kinds>] [--file <path|substr>] [--max-results <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--json]",
    "```",
    "Workspace-only lookup across all 5 languages (auto-detects workspace languages when `--lang` is omitted). Uses `#` all-symbols mode on Rust (classifying `macro_rules!` as `kind: \"macro\"`), ranks exact and production hits first, defaults to `--max-results 20`, and prints copy-pasteable `<relPath>::<qualifiedName>` targets.",
    "",
    "### `c80 outline` — File & Directory Skeleton",
    "```bash",
    "c80 outline <file|dir...> [--exported|--all] [--no-doc|--comments] [--depth <n>] [--match <regex>] [--kind <kinds>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--json]",
    "```",
    "Prints 1-based `L<start>-L<end>` spans, compact signatures, doc summaries, and barrel re-exports (`kind: \"reexport\"`). Directories default to `--exported --depth 1` (pass `--all` to show non-exported items; max 60 files, production-first). `--match <re>` (case-insensitive) and `--kind <kinds>` filter before budget compaction without collapsing nested members. Defaults to `--depth 2` on files and progressively compacts on overflow: every symbol stays before any doc, then doc summaries fill the spare bytes. `--no-doc` leaves docs out. `--comments` is for indexing tools, not for reading code: it needs `--json` and prints everything, which your shell will cut off.",
    "",
    "### `c80 body` — Surgical Symbol Extraction",
    "```bash",
    "c80 body <target...> [--lang <id>] [--no-doc] [--max-lines <n>] [--context <n>] [--budget <tokens>] [--raw] [--with-imports] [--root <dir>] [--actor <id>] [--json]",
    "```",
    "Accepts `<file>::<sym>`, `<file>:<line>`, or bare symbols (refusing `>= 2` matches with `ambiguous-symbol`). Supports Rust `impl` blocks (`\"file.rs::impl Type\"`, `\"file.rs::Trait for Type::method\"`), multi-arm `#[cfg(...)]` `variants[]`, `pub use` re-exports, and wrapper/declarative macros. Use `<file>:1` for the top-of-file header/preamble slice, `<file>:<line> --max-lines 40` for line-centered windows inside huge functions, `--context <n>` (`0..20`) for padding, `--raw` for exact-whitespace `edit_file` pasting, and `--with-imports` for top-of-file imports (deduplicated per file in batches).",
    "",
    "### `c80 pack` — One-Shot Budgeted Working Set",
    "```bash",
    "c80 pack <target> [--budget <tokens>] [--max-types <n>] [--max-lines <n>] [--max-callers <n>] [--context <n>] [--with-imports] [--no-shapes] [--no-reach] [--no-callers] [--no-tests] [--usages] [--root <dir>] [--actor <id>] [--json]",
    "```",
    "Returns `body`, optional `imports` (`--with-imports`), deduplicated mined `shapes`, direct workspace `reach` callees, and production-first `callers` in one round trip. Priority order: `body` -> `imports` -> `shapes` -> `reach` -> `callers` -> `usages`. `--usages` reserves a protected floor ahead of `shapes` and refuses with `--no-callers`; `--no-tests` excludes test callers (no-op warning with `--no-callers`). Dropped items appear in `budget.dropped[]`.",
    "",
    "### `c80 shape` — Bounded Cross-File Type Shapes",
    "```bash",
    "c80 shape <TypeName|file::Type...> [--file <path|dir>|--lang <id>] [--no-doc] [--budget <tokens>] [--root <dir>] [--actor <id>] [--json]",
    "```",
    "Returns `definedIn:definedLine`, fields/methods, transitive nested types (deduplicated across batches), and `import`/`using` lines. Doc summaries sit beside each method, type and field where the budget has room: use them to pick the right method to call. `--no-doc` leaves them out. Supports inline `<file>::<Type>`, `--file <dir>` scoping, Go `pkg.Type` and `const` enum variants, TS literal unions, Rust `#[derive(...)]`/visibility/cross-module inherent `impl`s, and C# enum/`partial` types (skipping BCL metadata).",
    "",
    "### `c80 callers` — Call Hierarchy, Usages & Reach",
    "```bash",
    "c80 callers <target...> [--lang <id>] [--no-tests] [--usages] [--context <n>] [--reach] [--max-callers <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--json]",
    "```",
    "Accepts `<file>::<sym>`, `<file>:<line>`, or bare symbols in single or batched calls. Production callers sort ahead of test callers. `--no-tests` excludes test callers before slicing; `--usages` adds verbatim workspace-only call-site windows (default `--context 2`, auto-extending unclosed `(`/`{` up to `+8` lines); `--reach` adds direct workspace callee signatures.",
    "",
    "### `c80 refs` — Workspace Symbol & Field References",
    "```bash",
    "c80 refs <target...> [--lang <id>] [--no-tests] [--no-def] [--context <n>] [--max-refs <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--json]",
    "```",
    "Finds reads/writes of struct fields, enum variants, constants, types, and callables across all 5 languages. Emits a verbatim `definitionWindow` by default (`--no-def` omits it; never counted in `refs[]`). Defaults to `--max-refs 25` and `--context 1` with un-dedented verbatim windows and multi-line auto-extension. Use `--no-tests` to exclude test sites.",
    "",
    "### `c80 verify`, `c80 stats`, Daemon & Skill Setup",
    "- `c80 verify <file...> [--remediate] [--root <dir>] [--actor <id>] [--json]`: runs native compilers (`cargo check`, `go test -c`, `tsc`, `pyright`, `dotnet build`) with zero LSP startup; `c80 verify --remediate` attaches LSP diagnostic fixes. Exit `2` (refused) > `1` (diagnostics) > `0` (clean).",
    "- `c80 stats [--root <dir>] [--actor <id>] [--since <iso|duration>] [--recent <n>] [--reset] [--json]`: in-memory daemon usage stats (never spawns `c80d`, never writes to disk). On `stats`, `--actor <id>` filters entries.",
    "- `c80 warm [--root <dir>] [--lang <id>] [--actor <id>]` / `c80 status [--root <dir>]` / `c80 stop [--root <dir>]`: start/pre-warm, inspect (`status` never spawns), or stop `c80d` (30-min default idle timeout, `C80_IDLE_MS`).",
    "- `c80 skill [--pointer] [--install [--target auto|all|claude|agents] [--dir <path>]] [--json]`: prints or installs `SKILL.md` (`--target` defaults to `auto`: detects `.claude`/`.agents` dirs, then `CLAUDE.md`/`AGENTS.md`, then agent env vars, else `all`; follows in-repo symlinks with dedup, refuses outside-workspace escapes).",
    "- `c80 antigravity <install|uninstall> [--dir <path>] [--json]` / `c80 mcp`: installs a native Antigravity plugin bundling the sandbox-safe stdio MCP server (`c80_*` MCP tools), rules, and skill so Antigravity keeps its terminal sandbox enabled on macOS, Linux, and Windows.",
    "",
    "## Epistemic Honesty & C# Roslyn Setup",
    "",
    "- **`provenZero: true`** is emitted only on clean, untruncated, zero-result queries with no `--no-tests` exclusions, no inactive `#[cfg(feature)]` candidates, and a linked non-trait-impl symbol. Treat `provenZero: false` (including `rust-trait-impl-dispatch`, `rust-detached-file`, inactive `#[cfg(feature)]`, and C# Roslyn) as unverified.",
    "- **Inactive `#[cfg]`:** Rust Cargo workspaces surface inactive feature-gated candidates in `inactiveCfgCandidates[]` and `meta.warnings[]`; `c80 outline` flags files with only inactive `#[cfg(...)]` items via `inactiveCfgHint: true`.",
    "- **C# (Roslyn) offline discovery:** `C80_ROSLYN_BIN`/`C80_ROSLYN_DLL` -> `roslyn-language-server` on `PATH`/`~/.dotnet/tools` -> VS Code/Cursor/AGY `ms-dotnettools.csharp-*` `.roslyn/`. Opens `.slnx`, `.sln`, or `.csproj` automatically.",
    "",
    "## 2-Line `AGENTS.md` Pointer",
    "",
    "Pair `SKILL.md` with these two lines in `AGENTS.md` (or `CLAUDE.md`) for consistent agent adoption:",
    "",
    "```markdown",
    AGENTS_POINTER,
    "```",
  ].join("\n") + "\n";

function safeRealPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideDir(baseReal: string, candidateReal: string): boolean {
  const rel = path.relative(baseReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function hasNonEmptyEnv(env: NodeJS.ProcessEnv, names: readonly string[]): boolean {
  for (const name of names) {
    const val = env[name];
    if (typeof val === "string" && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Walk `relSegments` from `startDir`, following in-repo symlinks hop-by-hop
 * so every intermediate hop stays strictly inside `baseReal`.
 * Loops, excessive depth, and any hop escaping `baseReal` throw before any write.
 */
function resolveSegmentsInRepo(
  baseReal: string,
  startDir: string,
  relSegments: readonly string[],
  activeSymlinks: Set<string>,
  hopState: { count: number },
  enforceLeafFile: boolean,
  isRootCall: boolean,
): string {
  let current = startDir;
  for (let i = 0; i < relSegments.length; i++) {
    const seg = relSegments[i];
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      const parent = path.dirname(current);
      if (!isInsideDir(baseReal, parent)) {
        throw new Error(`refusing to write through symlink escaping install directory: ${current}`);
      }
      current = parent;
      continue;
    }

    const next = path.join(current, seg);
    if (!isInsideDir(baseReal, next)) {
      throw new Error(`refusing to write through symlink escaping install directory: ${next}`);
    }

    const isLeaf = isRootCall && i === relSegments.length - 1;
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(next);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        current = next;
        continue;
      }
      if (code === "ELOOP") {
        throw new Error(`refusing to write through symlink loop: ${next}`);
      }
      throw err;
    }

    if (st.isSymbolicLink()) {
      if (activeSymlinks.has(next)) {
        throw new Error(`refusing to write through symlink loop: ${next}`);
      }
      hopState.count += 1;
      if (hopState.count > MAX_SYMLINK_HOPS) {
        throw new Error(`refusing to write through symlink loop (exceeded ${MAX_SYMLINK_HOPS} hops): ${next}`);
      }

      const rawTarget = fs.readlinkSync(next);
      activeSymlinks.add(next);
      try {
        let nextStart: string;
        let nextSegs: string[];
        if (path.isAbsolute(rawTarget)) {
          // Walk raw segments after the baseReal prefix so intermediate
          // symlinked segments followed by `..` are still checked hop-by-hop.
          if (rawTarget === baseReal) {
            nextStart = baseReal;
            nextSegs = [];
          } else if (rawTarget.startsWith(baseReal + path.sep)) {
            nextStart = baseReal;
            nextSegs = rawTarget.slice(baseReal.length + 1).split(/[\\/]+/);
          } else {
            throw new Error(`refusing to write through symlink escaping install directory: ${next} -> ${rawTarget}`);
          }
        } else {
          nextStart = path.dirname(next);
          nextSegs = rawTarget.split(/[\\/]+/);
        }
        current = resolveSegmentsInRepo(baseReal, nextStart, nextSegs, activeSymlinks, hopState, false, false);
      } finally {
        activeSymlinks.delete(next);
      }

      // Check the resolved symlink target type for remaining directory or leaf rules.
      let targetStat: fs.Stats | undefined;
      try {
        targetStat = fs.lstatSync(current);
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw err;
        }
      }
      if (targetStat !== undefined) {
        const expectDir = isRootCall && !isLeaf;
        if (expectDir && !targetStat.isDirectory()) {
          throw new Error(`expected directory but found non-directory: ${current}`);
        }
        if (enforceLeafFile && isLeaf && targetStat.isDirectory()) {
          throw new Error(`expected file path but found directory: ${current}`);
        }
      }
      if (enforceLeafFile && isLeaf && path.basename(current) !== "SKILL.md") {
        throw new Error(`refusing to write through symlink targeting non-SKILL.md file: ${next} -> ${current}`);
      }
      continue;
    }

    if (isRootCall && !isLeaf && !st.isDirectory()) {
      throw new Error(`expected directory but found non-directory: ${next}`);
    }
    if (enforceLeafFile && isLeaf && st.isDirectory()) {
      throw new Error(`expected file path but found directory: ${next}`);
    }
    current = next;
  }
  return current;
}

function resolveDestinationSafe(baseReal: string, relSegments: readonly string[]): string {
  return resolveSegmentsInRepo(baseReal, baseReal, relSegments, new Set(), { count: 0 }, true, true);
}

/**
 * Check whether `.claude` or `.agents` exists as a directory or in-repo symlink to a directory.
 * Symlinks escaping `baseReal` or looping throw immediately so auto-detect never silently skips them.
 */
function hasAgentDir(baseReal: string, dirName: string): boolean {
  const full = path.join(baseReal, dirName);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(full);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return false;
    if (code === "ELOOP") {
      throw new Error(`refusing to write through symlink loop: ${full}`);
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    const resolved = resolveSegmentsInRepo(baseReal, baseReal, [dirName], new Set(), { count: 0 }, false, true);
    try {
      return fs.statSync(resolved).isDirectory();
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw err;
    }
  }
  return st.isDirectory();
}

function hasMarkerFile(baseReal: string, fileName: string): boolean {
  try {
    return fs.statSync(path.join(baseReal, fileName)).isFile();
  } catch {
    return false;
  }
}

function pickPair(hasClaude: boolean, hasAgents: boolean): "claude" | "agents" | "all" | undefined {
  if (hasClaude && hasAgents) return "all";
  if (hasClaude) return "claude";
  if (hasAgents) return "agents";
  return undefined;
}

function detectInstallTarget(baseReal: string, env: NodeJS.ProcessEnv): "claude" | "agents" | "all" {
  // 1. Existing .claude / .agents directories (or in-repo symlinks to directories).
  const claudeDir = hasAgentDir(baseReal, ".claude");
  const agentsDir = hasAgentDir(baseReal, ".agents");
  const byDir = pickPair(claudeDir, agentsDir);
  if (byDir !== undefined) return byDir;

  // 2. Existing CLAUDE.md / AGENTS.md marker files.
  const byMarker = pickPair(hasMarkerFile(baseReal, "CLAUDE.md"), hasMarkerFile(baseReal, "AGENTS.md"));
  if (byMarker !== undefined) return byMarker;

  // 3. Running agent environment variables.
  const byEnv = pickPair(hasNonEmptyEnv(env, CLAUDE_ENV_VARS), hasNonEmptyEnv(env, AGENTS_ENV_VARS));
  if (byEnv !== undefined) return byEnv;

  // 4. Clean fallback.
  return "all";
}

function targetSegments(resolvedTarget: "claude" | "agents" | "all"): readonly (readonly string[])[] {
  if (resolvedTarget === "claude") {
    return [[".claude", "skills", "c80", "SKILL.md"]];
  }
  if (resolvedTarget === "agents") {
    return [[".agents", "skills", "c80", "SKILL.md"]];
  }
  return [
    [".claude", "skills", "c80", "SKILL.md"],
    [".agents", "skills", "c80", "SKILL.md"],
  ];
}

export function runSkill(opts: SkillOptions): SkillOutcome {
  const started = Date.now();
  const coldStartMs =
    opts.processStartMs !== undefined ? Math.max(0, Math.round(started - opts.processStartMs)) : undefined;
  const baseDir = path.resolve(opts.dir ?? process.cwd());

  if (opts.mode === "print") {
    const queryMs = Math.max(0, Date.now() - started);
    return {
      exitCode: EXIT_OK,
      envelope: {
        ok: true,
        command: "skill",
        result: {
          version: C80_VERSION,
          skillMarkdown: SKILL_MARKDOWN,
          agentsPointer: AGENTS_POINTER,
        },
        meta: {
          workspaceRoot: safeRealPath(baseDir),
          ...(coldStartMs !== undefined ? { coldStartMs } : {}),
          queryMs,
          warnings: [],
        },
      },
      // c80.ts appends a single trailing newline when printing outcome.text.
      text: SKILL_MARKDOWN.endsWith("\n") ? SKILL_MARKDOWN.slice(0, -1) : SKILL_MARKDOWN,
    };
  }

  if (opts.mode === "pointer") {
    const queryMs = Math.max(0, Date.now() - started);
    return {
      exitCode: EXIT_OK,
      envelope: {
        ok: true,
        command: "skill",
        result: {
          version: C80_VERSION,
          skillMarkdown: SKILL_MARKDOWN,
          agentsPointer: AGENTS_POINTER,
        },
        meta: {
          workspaceRoot: safeRealPath(baseDir),
          ...(coldStartMs !== undefined ? { coldStartMs } : {}),
          queryMs,
          warnings: [],
        },
      },
      text: AGENTS_POINTER,
    };
  }

  // Install mode: validate target dir and refuse any outside-workspace symlink escape before writing.
  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(baseDir);
  } catch {
    return {
      exitCode: EXIT_REFUSAL,
      envelope: {
        ok: false,
        command: "skill",
        error: { code: "usage", message: `install directory does not exist: ${baseDir}` },
        meta: {
          workspaceRoot: safeRealPath(process.cwd()),
          ...(coldStartMs !== undefined ? { coldStartMs } : {}),
          queryMs: Math.max(0, Date.now() - started),
          warnings: [],
        },
      },
      text: `install directory does not exist: ${baseDir}`,
    };
  }
  if (!dirStat.isDirectory()) {
    return {
      exitCode: EXIT_REFUSAL,
      envelope: {
        ok: false,
        command: "skill",
        error: { code: "usage", message: `install path is not a directory: ${baseDir}` },
        meta: {
          workspaceRoot: safeRealPath(process.cwd()),
          ...(coldStartMs !== undefined ? { coldStartMs } : {}),
          queryMs: Math.max(0, Date.now() - started),
          warnings: [],
        },
      },
      text: `install path is not a directory: ${baseDir}`,
    };
  }

  const baseReal = fs.realpathSync(baseDir);
  const env = opts.env ?? process.env;

  try {
    const resolvedTarget = opts.target === "auto" ? detectInstallTarget(baseReal, env) : opts.target;
    const destinations = targetSegments(resolvedTarget);
    const seen = new Set<string>();
    const resolvedTargets: string[] = [];

    // Pre-validate every destination before creating any directory or writing any file.
    for (const segs of destinations) {
      const canonical = resolveDestinationSafe(baseReal, segs);
      if (!seen.has(canonical)) {
        seen.add(canonical);
        resolvedTargets.push(canonical);
      }
    }

    const written: string[] = [];
    for (const dest of resolvedTargets) {
      const parentDir = path.dirname(dest);
      fs.mkdirSync(parentDir, { recursive: true });
      const parentReal = fs.realpathSync(parentDir);
      if (!isInsideDir(baseReal, parentReal)) {
        throw new Error(`refusing to write outside install directory: ${dest}`);
      }
      fs.writeFileSync(dest, SKILL_MARKDOWN, { encoding: "utf8", mode: 0o644 });
      written.push(dest);
    }

    const queryMs = Math.max(0, Date.now() - started);
    const lines = [
      ...written.map((p) => `installed ${p}`),
      "",
      "Add these 2 lines to CLAUDE.md or AGENTS.md (lifts agent adoption from 28% to 100%):",
      AGENTS_POINTER,
    ];
    return {
      exitCode: EXIT_OK,
      envelope: {
        ok: true,
        command: "skill",
        result: {
          version: C80_VERSION,
          skillMarkdown: SKILL_MARKDOWN,
          agentsPointer: AGENTS_POINTER,
          written,
        },
        meta: {
          workspaceRoot: baseReal,
          ...(coldStartMs !== undefined ? { coldStartMs } : {}),
          queryMs,
          warnings: [],
        },
      },
      text: lines.join("\n"),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      exitCode: EXIT_REFUSAL,
      envelope: {
        ok: false,
        command: "skill",
        error: { code: "usage", message: msg },
        meta: {
          workspaceRoot: baseReal,
          ...(coldStartMs !== undefined ? { coldStartMs } : {}),
          queryMs: Math.max(0, Date.now() - started),
          warnings: [],
        },
      },
      text: msg,
    };
  }
}
