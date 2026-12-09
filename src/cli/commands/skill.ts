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
export type SkillInstallTarget = "all" | "claude" | "agents";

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
  processStartMs?: number;
}

export const AGENTS_POINTER = [
  "- Before full-file reads, orient with `c80 outline <file...>`, extract symbols with `c80 body <file>::<sym>`, gather full function context with `c80 pack <file>::<fn>`, and inspect types with `c80 shape <TypeName...> --lang <lang>` (use `--file <path>` or Go `pkg.Type` on collisions).",
  "- Before refactoring signatures or tracing callers across files, run `c80 callers <file>::<symbol> [--usages] [--reach]` and treat zero callers as proven only when `provenZero` is true.",
].join("\n");

export const SKILL_MARKDOWN =
  [
    "---",
    "name: c80",
    "description: Local semantic navigation (`c80 outline`, `c80 body`, `c80 pack`), bounded cross-file type shapes (`c80 shape`), call-hierarchy callers (`c80 callers`), and compiler-directed verification (`c80 verify`) backed by the local `c80d` language-server daemon.",
    "---",
    "",
    "# `c80` Local Semantic Tooling",
    "",
    "Reading a 1,500-line file just to orient yourself, grab one function, or check struct fields, derives, imports, or callers burns context window and causes compile retries. `c80` queries the project's real language servers through a warm local daemon (`c80d`) across Rust, Go, TypeScript/JavaScript, and Python (plus zero-LSP `c80 verify` for C#).",
    "",
    "Copy this template to `.claude/skills/c80/SKILL.md` or `.agents/skills/c80/SKILL.md`, and pair it with the 2-line pointer block at the end of this file.",
    "",
    "## `c80 outline`: File Structural Skeleton",
    "",
    "Orient in unfamiliar files before calling full-file `read`.",
    "",
    "```bash",
    "# Single file (unlimited default, depth 2)",
    "c80 outline <file> [--exported] [--depth <n>] [--budget <tokens>] [--root <dir>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 outline src/cli/shapeCore.ts --exported",
    "c80 outline src/attributes.rs --depth 1",
    "",
    "# Multi-file batch (one miss never aborts remaining files)",
    "c80 outline <file...> [--exported] [--depth <n>] [--budget <tokens>] [--json]",
    "c80 outline src/lib.rs src/attributes.rs --exported",
    "```",
    "",
    "Flags and guarantees:",
    "",
    "- `--depth <n>`: symbol nesting depth (default `2`: top-level items plus direct members; `1`: top-level only).",
    "- `--budget <tokens>`: token cap (default `0`, unlimited). When `> 0`, drops trailing top-level symbols whole without splitting mid-symbol and reports `truncated: true` with `omittedCount`.",
    "- `--exported`: keeps public/exported items only (Rust `pub` and public-facing `impl` blocks, Go uppercase identifiers, TS/JS `export`, Python non-underscore or `__all__`).",
    "- **Compact signatures + doc summaries:** prints 1-based `L<start>-L<end>` spans, body-stripped single-line signatures, and first-line doc comments (including Python docstrings) while filtering local variables, imports, and anonymous callbacks.",
    "- **Direct round-trip to `c80 body`:** every emitted `qualifiedName` (`Type::method`, `Class.method`, Go `Type.Method`) works directly in `c80 body <file>::<qualifiedName>` and `c80 callers <file>::<qualifiedName>`.",
    "- **Batch resilience:** two or more files render sections separated by `---` (or JSON `batch: true` with `results[]`), exit `0` when at least one file resolves, and exit `2` only when every file fails or the daemon refuses.",
    "",
    "## `c80 body`: Surgical Symbol Extraction",
    "",
    "Extract only the exact source span of one or more symbols with 1-based line numbers instead of guessing line windows with `read`.",
    "",
    "```bash",
    "# Single target (<file>::<symbol> or 1-based <file>:<line> fallback)",
    "c80 body <target> [--no-doc] [--max-lines <n>] [--root <dir>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 body src/core/dataShape.ts::walkDataShape",
    "c80 body src/attributes.rs::Attributes::insert",
    "c80 body table/table.go::Table.Size",
    "c80 body src/lib.rs:42",
    "",
    "# Multi-target batch across files and languages (one miss never aborts the rest)",
    "c80 body <target...> [--no-doc] [--max-lines <n>] [--json]",
    "c80 body src/lib.rs::PutOptions src/attributes.rs::Attributes::insert",
    "```",
    "",
    "Flags and guarantees:",
    "",
    "- **Callables and non-callables:** resolves functions, methods, constructors, structs, enums, traits, interfaces, classes, type aliases, modules, and top-level constants/variables.",
    "- **Full symbol by default:** `--max-lines <n>` defaults to `0` (unlimited). When `> 0` and the symbol exceeds the cap, slices cleanly and reports `truncated: true` with `totalSymbolLines`.",
    "- **Docs and attributes preserved:** includes contiguous attached doc comments (`///`, `/** ... */`, `//`, `#`) and attributes/decorators (`#[derive(...)]`, `#[cfg(...)]`, `@decorator`). Pass `--no-doc` to start at the declaration/attribute head instead.",
    "- **Ambiguity refusal:** colliding bare names in the same file refuse with exit `2` (`ambiguous-symbol`) and list every `file:line` candidate; re-run with `Type::method`, `Class.method`, `Type.Method`, or `<file>:<line>`.",
    "- **Multi-file/multi-language batching:** two or more targets isolate partial failures (exit `0` when at least one resolves; exit `2` only when all fail or the daemon refuses).",
    "",
    "## `c80 pack`: One-Shot Budgeted Working Set",
    "",
    "Pull a callable's full editing context in one daemon round trip: target `body` + referenced `shapes` + direct workspace `reach` callees + `callers` summary.",
    "",
    "```bash",
    "c80 pack <target> [--budget <tokens>] [--max-types <n>] [--max-lines <n>] [--max-callers <n>] [--no-shapes] [--no-reach] [--no-callers] [--usages] [--root <dir>] [--wait-ready <ms>] [--no-wait] [--json]",
    "",
    "# Examples",
    "c80 pack src/cli/callersCore.ts::callersWithExtractor",
    "c80 pack src/attributes.rs::Attributes::insert --json",
    "c80 pack table/table.go::OpenTable --usages",
    "c80 pack model.py::Order.total --no-callers --budget 6000",
    "```",
    "",
    "Defaults and flags:",
    "",
    "- `--budget <tokens>`: total token budget across the pack (default `12000`; `0` = unlimited with `budget.limitTokens: null`).",
    "- `--max-types <n>`: max mined types to resolve into `shapes` (default `16`; `0` = unlimited).",
    "- `--max-lines <n>`: optional line cap on `body` (default `0`, unlimited).",
    "- `--max-callers <n>`: max incoming callers (default `50`).",
    "- `--no-shapes`, `--no-reach`, `--no-callers`: omit those sections and skip the underlying LSP work completely.",
    "- `--usages`: opt-in workspace-only call-site windows. Refused with exit `2` (`usage`) when combined with `--no-callers`.",
    "",
    "Budget priority and honesty:",
    "",
    "- Items pack in strict priority order: `body` -> `shapes` -> `reach` -> `callers` -> `usages`. `body` always lands first; overflow items drop whole (never cut mid-item) and appear in `budget.dropped[]` with explicit causes (`budget`, `max-types`, `ambiguous`, `not-found`, `truncated`).",
    "- Shared transitive type definitions are deduplicated across `shapes`.",
    "- `callers` preserves the `provenZero` and workspace-only `--usages` honesty rules from `c80 callers`.",
    "",
    "## `c80 shape`: Bounded Cross-File Type Shapes",
    "",
    "Query type definitions before calling `read` on external source files.",
    "",
    "```bash",
    "# Single symbol",
    "c80 shape <TypeName> [--file <path>|--lang <id>] [--budget <tokens>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 shape PutOptions --lang rust",
    "c80 shape DropCause --lang typescript",
    "",
    "# Multi-symbol batch (shares one warm daemon sync; one miss never aborts the rest)",
    "c80 shape <TypeName...> [--file <path>|--lang <id>] [--budget <tokens>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 shape TypeA TypeB TypeC --lang <rust|go|typescript|python>",
    "c80 shape WriteBatch Entry CompressionType --lang go",
    "",
    "# Disambiguate colliding symbols with --file or Go pkg.Type qualification",
    "c80 shape Error --file src/lib.rs",
    "c80 shape Options --file table/table.go",
    "c80 shape table.Options --lang go",
    "```",
    "",
    "What `c80 shape` returns without confirmation reads:",
    "",
    "- **Exact location:** `definedIn:definedLine` (1-based declaration line) in both text headers and JSON.",
    "- **Exact import:** `importLine` ready to paste when resolvable.",
    "- **Transitive field shapes:** bounded nested field types under `--budget` (default `4000` tokens; explicit positive integers override the frontier default).",
    "- **Rust attributes:** `#[derive(...)]` lines above `struct` and `enum` declarations, preserved even across doc comments, `#[cfg(...)]`, and `#[allow(...)]`.",
    "- **Go full surface:** exported methods prioritized ahead of unexported helpers, struct fields preserved alongside methods, `pkg.Type` package-qualified lookup (e.g. `table.Options`, `options.CompressionType`), and package `const` enum variants for named scalar types (including `iota` blocks).",
    "- **TypeScript literal unions:** non-object type aliases and string/number/boolean literal unions render their full `type Name = ...` RHS instead of primitive prototype methods.",
    "- **Batch resilience:** passing two or more type names renders sections separated by `---` (or JSON `batch: true` with `results[]`), exits `0` when at least one symbol resolves, and exits `2` only when every symbol fails or the daemon refuses.",
    "",
    "Do not re-read a file whose type shape `c80 shape` already returned; pull specific implementations with `c80 body` or `c80 pack`. When a name collides across files or packages, re-run with `--file <path>` (or `pkg.Type` in Go).",
    "",
    "## `c80 callers`: Call Hierarchy, Blast Radius, Usages, and Reach",
    "",
    "Use `c80 callers` before changing a signature, deleting a helper, or tracing cross-module call sites.",
    "",
    "```bash",
    "c80 callers <file>::<symbol> [--usages] [--reach] [--max-callers <n>] [--root <dir>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 callers <file>:<line>    # 1-based line fallback",
    "",
    "# Examples across languages",
    "c80 callers src/core/dataShape.ts::walkDataShape --json",
    "c80 callers src/lib.rs::Type::method --usages",
    "c80 callers table/table.go::OpenTable --usages --reach",
    "c80 callers model.py::Class.method --max-callers 50 --json",
    "```",
    "",
    "Flags:",
    "",
    "- `--usages`: attaches trimmed call-site context windows (`usages[]`) strictly filtered to files inside the canonical workspace root. External dependencies and stdlib files never enter `usages[]`.",
    "- `--reach`: opt-in direct workspace callee contracts (`reach[]` with `name`, `file`, `line`, `signature`). Off by default; zero callee definition hops run unless `--reach` is passed.",
    "- `--max-callers <n>`: caps incoming-call traversal (`truncated: true` if hit).",
    "- `--root <dir>`: explicit workspace root override.",
    "- `--wait-ready <ms>` / `--no-wait`: control cold-index wait behavior (default `45000` ms).",
    "- `--json`: returns the structured `CallersResult` envelope.",
    "",
    "Epistemic honesty:",
    "",
    "- `provenZero: true` is emitted **only** when `callHierarchyProvider` succeeded cleanly with 0 callers, 0 failed LSP requests, and no truncation.",
    "- Whenever `callHierarchyProvider` is unsupported or an LSP request fails or times out, `provenZero` is `false` and `unverifiedReason` explains why. When traversal hits `--max-callers`, `provenZero` is `false` and `truncated` is `true` (with `unverifiedReason` also populated only if `callers` is empty or a partial/unmappable-caller failure occurred). Never treat an unverified zero as proof that a symbol is unused.",
    "- Missing files or symbols refuse with exit `2` (`not-found` or `ambiguous-symbol`), never a zero-caller answer.",
    "",
    "## `c80 verify` and Daemon Lifecycle",
    "",
    "- `c80 verify <file> [--remediate] [--json] [--wait-ready <ms>] [--no-wait]`: plain `verify` runs the project's native compiler (`cargo check`, `go test -c`, `tsc`, `pyright`, `dotnet build`) with zero LSP startup (`0` clean, `1` errors, `2` refusal). Add `--remediate` to attach per-file LSP remediation (real member signatures, Cargo feature hints, deterministic qualification edits) to diagnostics in the target file.",
    "- `c80 warm [--root <dir>] [--lang <id>] [--json]`: start `c80d` and pre-warm language servers for the workspace.",
    "- `c80 status [--root <dir>] [--json]`: inspect daemon PID, socket path, and loaded extractors without spawning a daemon.",
    "- `c80 stop [--root <dir>] [--json]`: stop `c80d` and reap all child language servers cleanly.",
    "",
    "## 2-Line `AGENTS.md` Pointer",
    "",
    "Progressive-disclosure skills alone under-fire on capable agents: controlled benchmarks measured **28% (`5/18`)** adoption from `SKILL.md` alone vs **100% (`6/6`)** when paired with a 2-line rule in `AGENTS.md` (or `CLAUDE.md`). Add these two lines to your project's `AGENTS.md`:",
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

function assertNoSymlinkSegments(baseReal: string, relSegments: readonly string[]): string {
  let current = baseReal;
  for (let i = 0; i < relSegments.length; i++) {
    current = path.join(current, relSegments[i]);
    const isLeaf = i === relSegments.length - 1;
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(current);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        continue;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to write through symlink: ${current}`);
    }
    if (!isLeaf && !st.isDirectory()) {
      throw new Error(`expected directory but found non-directory: ${current}`);
    }
    if (isLeaf && st.isDirectory()) {
      throw new Error(`expected file path but found directory: ${current}`);
    }
  }
  return current;
}

function targetSegments(target: SkillInstallTarget): readonly (readonly string[])[] {
  if (target === "claude") {
    return [[".claude", "skills", "c80", "SKILL.md"]];
  }
  if (target === "agents") {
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

  // Install mode: validate target dir and refuse any symlink escape before writing.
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
  const destinations = targetSegments(opts.target);
  const resolvedTargets: string[] = [];

  try {
    // Pre-validate every destination before creating any directory or writing any file.
    for (const segs of destinations) {
      resolvedTargets.push(assertNoSymlinkSegments(baseReal, segs));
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
