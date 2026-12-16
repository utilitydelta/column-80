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
  "- On multi-file tasks, unknown filepaths, large files (>500 lines), or cross-file types, prefer `c80` over `Read`/`grep`/`sed` (overrides Bash habits): locate symbols with `c80 find <Symbol...>` (or bare targets with `--lang`), batch types with `c80 shape <Type...> --lang <lang>`, orient with `c80 outline <file|dir> --match <re>` (or `--exported --depth 1`), read with `c80 body <target...> --with-imports`, or pack context with `c80 pack <file>::<fn> --with-imports`.",
  "- On cross-file refactors, name collisions, or struct-field renames (skip on trivial 1-file unique-name edits), use `c80 callers <target...> --usages [--context <n>] [--no-tests] [--reach]` or `c80 refs <target...> [--context <n>] [--no-tests]` (includes `definitionWindow`; edit straight from verbatim windows; skip confirmation grep; check `provenZero` & inactive `#[cfg]`) instead of `grep`, and run `c80 verify <file> --remediate`.",
].join("\n");

export const SKILL_MARKDOWN =
  [
    "---",
    "name: c80",
    "description: Local compiler-backed LSP CLI for zero-filepath discovery, multi-file refactors, large files (>500L), and cross-file types (`c80 find`, `shape`, `outline`, `body --with-imports`, `pack`, `callers --usages`, `refs`, `verify --remediate`, `stats`) backed by the local `c80d` language-server daemon.",
    "---",
    "",
    "# `c80` Local Semantic Tooling",
    "",
    "Reading a 1,500-line file or chasing callers across modules with shell `grep`/`sed` just to locate a class, check struct fields, derives, imports, or callers burns context window and causes compile retries. `c80` queries real language servers through a warm local daemon (`c80d`) across Rust, Go, TypeScript/JavaScript, Python, and C# (Roslyn) with zero VS Code dependency and zero telemetry.",
    "",
    "Copy this template to `.claude/skills/c80/SKILL.md` or `.agents/skills/c80/SKILL.md`, and pair it with the 2-line pointer block at the end of this file.",
    "",
    "## When to Use `c80` (and When to Skip It)",
    "",
    "Use `c80` ahead of `Read`, `grep`, and `sed` (even in Bash-first harnesses) when:",
    "",
    "- **Unknown file paths or multi-symbol discovery:** batch lookups in one `c80 find <Symbol...>` call (or pass bare symbol targets directly to `c80 body`, `c80 callers`, and `c80 refs` with optional `--lang <id>`) instead of running `rg -l`.",
    "- **Looking up 2+ cross-file or external types:** batch them in one `c80 shape TypeA TypeB ... --lang <lang>` call instead of reading multiple files.",
    "- **Orienting in large files (`>500` lines) or multi-file directories:** run `c80 outline <file|dir> --match <re>` (to surface nested `impl`/`class` methods before budget collapse) or `c80 outline <file|dir> --exported --depth 1` before slicing or reading.",
    "- **Extracting functions to edit:** pass `--with-imports` (`c80 body <target...> --with-imports` or `c80 pack <file>::<fn> --with-imports`) whenever you have not opened the file, so edits do not trigger missing-import compile retries.",
    "- **Tracing cross-file callers, colliding names, or struct-field renames:** run `c80 callers --usages` or `c80 refs` (which includes `definitionWindow` by default), edit straight from the verbatim windows, and skip duplicate confirmation `grep` when clean.",
    "",
    "Skip `c80` and use plain `rg`/`grep` when:",
    "",
    "- **Trivial 1-file edits with unique names:** a single literal grep inside one file already shows every site.",
    "- **Literal strings, error messages, configs, or proto files:** non-symbol text searches belong to `rg`/`grep`.",
    "",
    "## `c80 find`: Zero-Filepath Workspace Symbol Discovery",
    "",
    "Locate one or more symbols across the workspace without knowing their file paths. Batch multiple queries in one warm daemon call instead of running sequential `rg -l` hunts.",
    "",
    "```bash",
    "c80 find <query...> [--lang <id>] [--kind <kinds>] [--file <path|substr>] [--max-results <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 find collectUsageWindows",
    "c80 find ClusterVNodeStartup ApiV2Plugin ApiErrors AllSubscription --lang cs",
    "c80 find ShardCore --kind struct --file shard/",
    "c80 find wake --lang rs --kind macro",
    "c80 find OpenTable WriteBatch --lang go --max-results 10",
    "```",
    "",
    "Flags and guarantees:",
    "",
    "- **All 5 LSP languages + auto-detection:** queries `rust-analyzer`, `gopls`, TypeScript/JavaScript (`getNavigateToItems`), `pyright`, and Roslyn `workspace/symbol`. When `--lang` is omitted, infers the language from `--file` or auto-detects workspace languages under `--root` (merging deterministically across multi-language repos; refuses `unsupported-language` only when none exist).",
    "- **Rust `#` all-symbols query & `macro_rules!` `kind: \"macro\"`:** on Rust workspaces, `c80 find` automatically queries `rust-analyzer` with `#` (`all_symbols` mode, bypassing default `only_types` fuzzy type shadowing so exact `impl` methods, functions, constants, and macros surface cleanly while keeping `c80 shape`'s `only_types` fast path untouched) and classifies Rust declarative `macro_rules!` / `macro` definitions as `kind: \"macro\"` (selectable via `--kind macro`).",
    "- **Workspace-only filtering:** strictly restricts results to files inside the canonical workspace root and skips `.git/`, `target/`, `node_modules/`, `bin/`, `obj/`, `.venv/`, `vendor/`, Cargo registries, Go module caches, and Roslyn metadata-as-source.",
    "- **Deterministic ranking & copy-pasteable targets:** ranks exact bare/qualified matches ahead of prefix matches ahead of substring matches, production files (`isTest: false`) ahead of test files, and exported symbols ahead of private symbols. Each match prints a single-line disk signature (capped at 160 chars) and a ready-to-paste `target` (`<relPath>::<qualifiedName>`).",
    "- **`--kind <kinds>` & `--file <path|substr>`:** filter by canonical `OutlineSymbolKind` CSV (`fn`, `method`, `struct`, `enum`, `trait`, `interface`, `class`, `type`, `const`, `field`, `module`, `macro`, etc.) or workspace-relative path substring.",
    "- **Shell-safe defaults & batching:** `--max-results <n>` defaults to `20` and `--budget <tokens>` defaults to `2000` tokens (`~8 KB`, `< 9.5 KB` / `< 10 KB` shell-safe ceiling; `--budget 0` remains an explicit unlimited escape hatch, while truncation footers guide toward `--file`, `--kind`, or smaller batches). Multi-query batches share one daemon sync, separate sections with `---`, return `{ batch: true, results }` in `--json`, exit `0` when at least one query resolves, and exit `2` only when all fail. Every `c80 find` call is recorded by `c80 stats` (accepts `--actor <id>`).",
    "",
    "## `c80 outline`: File & Directory Structural Skeleton",
    "",
    "Orient in unfamiliar modules, large (`>500` lines) files, or multi-file directories before calling `Read` or slicing with `grep`/`sed`.",
    "",
    "```bash",
    "c80 outline <file|dir...> [--exported] [--depth <n>] [--match <regex>] [--kind <kinds>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 outline src/cli/shapeCore.ts --exported --depth 1",
    "c80 outline src/shard/sequencer.rs --match \"fed|truncate|rewind|Flight\"",
    "c80 outline src/cli --exported --depth 1",
    "c80 outline src/lib.rs src/attributes.rs --kind struct,enum,fn",
    "```",
    "",
    "Flags and guarantees:",
    "",
    "- **`--match <regex>`:** case-insensitive JavaScript `RegExp` matched against `name`, `qualifiedName`, and `signature` **before** `--budget` compaction and ignoring `--depth 1` collapse when `--depth` was not explicitly passed, so nested `impl`/`class` methods in 5,000-line files stay visible. Retains enclosing container nodes as structural context; exits `0` cleanly with `symbols: []` when nothing matches (invalid regex exits `2` `usage`).",
    "- **`--kind <kinds>`:** comma-separated `OutlineSymbolKind` filter (`fn`, `method`, `struct`, `enum`, `trait`, `interface`, `class`, `type`, `const`, `field`, `module`, `macro`, `reexport`, plus `function` -> `fn`, `impl`; unknown kinds exit `2` `usage`), applied alongside `--match` before compaction while preserving enclosing containers.",
    "- **Directory mode (`<dir...>`):** recursively collects workspace-owned code files (`.rs`, `.go`, `.ts`, `.tsx`, `.js`, `.jsx`, `.py`, `.cs`), skipping `.git/`, `target/`, `node_modules/`, `bin/`, `obj/`, `.venv/`, `vendor/`, hidden directories, and generated `*.d.ts`/`*.pb.go`/`*.g.cs` files. Sorts production files ahead of test files, caps at `60` files (`omittedFiles` reported), defaults to `--exported --depth 1` when omitted, and shares a shell-safe `2000`-token (`< 9.5 KB`) budget across all files using grouped one-line compact summaries (`relPath (N lines): struct A, B; fn c, d`) before dropping trailing files.",
    "- `--depth <n>`: symbol nesting depth (default `2`: top-level items plus direct members; `1`: top-level only). Explicit `--depth` is never silently collapsed by compaction.",
    "- `--budget <tokens>`: shell-safe default is `2000` tokens (`~8 KB`, staying below the 10 KB shell-output ceiling across single files, directories, and multi-file batches). Avoid `--budget 0` on large files: unlimited output overflows the 10 KB shell-truncation cap, so reserve `--budget 0` as an explicit unlimited escape hatch for small files; compaction/omission footers guide toward `--match <re>`, `--kind <kinds>`, `--exported`, or targeting a subdirectory.",
    "- **Progressive compaction:** when the default `2000`-token budget overflows, `outline` compacts deterministically in order: `docs-trimmed` (doc summaries capped at 60 chars) -> `docs-omitted` -> `depth-collapsed` (collapses depth-2 members with `childCount`, skipped if `--depth` was passed explicitly) -> `truncated` (drops trailing top-level symbols whole with `omittedCount`). Reports `compaction` metadata in JSON and a footer line in text. Explicit positive `--budget <n>` truncates trailing top-level symbols whole without mutating retained docs or children.",
    "- **Barrel re-exports preserved:** public re-exports in Rust (`pub use`, `pub(crate) use`, `pub(super) use`) and TypeScript/JavaScript (`export { ... } from`, `export * from`) stay in the outline as `kind: \"reexport\"`, `exported: true` with compacted single-line signatures (private `use` and plain `import` lines remain filtered), so barrel `mod.rs` and `index.ts` files return non-empty skeletons under `--exported` and `--budget`.",
    "- **Rust wrapper-macro visibility (`cfg_*! { ... }`) & inactive-`#[cfg]` hint:** lexically surfaces Rust items wrapped in top-level, `mod`-level, and inside-`impl` brace wrapper macros (such as `cfg_net! { ... }` and `cfg_not_wasip1! { ... }`) into the outline tree with zero duplicates (real LSP symbols always win, `macro_rules!` definition bodies are excluded, and inherent `impl` `--exported` propagation includes wrapped `pub` methods). When an unfiltered `outline` (no `--match`/`--kind`) on a `.rs` file has `0` active symbols on the host target while the file contains inactive `#[cfg(...)]`, `#![cfg_attr(...)]`, or `cfg_if!` item declarations, `outline` sets `inactiveCfgHint: true`, appends a warning to `meta.warnings[]`, and prints `(0 active symbols; file contains inactive #[cfg(...)] items)` instead of a silent empty body.",
    "- `--exported`: keeps public/exported items only (Rust `pub` and public-facing `impl` blocks, Go uppercase identifiers, TS/JS `export`, Python non-underscore or `__all__`, C# `public`/`protected` excluding `file`-scoped and implicit `internal`).",
    "- **Compact signatures + doc summaries:** prints 1-based `L<start>-L<end>` spans, body-stripped single-line signatures, and first-line doc comments (including Python docstrings and C# XML `<summary>`) while filtering local variables, private imports, and anonymous callbacks.",
    "- **Direct round-trip to `c80 body`:** every emitted `qualifiedName` (`Type::method`, `Class.method`, Go `Type.Method`, C# overloaded `Store.Process(int)`) works directly in `c80 body <file>::<qualifiedName>`, `c80 callers <file>::<qualifiedName>`, and `c80 refs <file>::<qualifiedName>`.",
    "- **Batch resilience & `--root <dir>`:** two or more files render sections separated by `---` (or JSON `batch: true` with `results[]`), exit `0` when at least one file resolves, and exit `2` only when every file fails or the daemon refuses. Pass `--root <dir>` when running outside the workspace.",
    "",
    "## `c80 body`: Surgical Symbol Extraction",
    "",
    "Extract only the exact source span of one or more symbols with 1-based line numbers instead of guessing line windows with `read`. Accepts `<file>::<sym>`, `<file>:<line>`, or bare symbol names without a file path. Batch related symbols in one call instead of spending sequential turns.",
    "",
    "```bash",
    "c80 body <target...> [--lang <id>] [--no-doc] [--max-lines <n>] [--context <n>] [--budget <tokens>] [--raw] [--with-imports] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 body collectUsageWindows",
    "c80 body ShardCore::admit_writes --lang rs --with-imports",
    "c80 body src/core/dataShape.ts::walkDataShape --with-imports --context 2 --raw",
    "c80 body src/attributes.rs::Attributes::insert",
    "c80 body \"src/tape.rs::impl Tape\" \"src/tcp.rs::AsyncWrite for TcpStream<B>\"",
    "c80 body \"src/s3.rs::S3Downloader for Sidecar::list_objects\"",
    "c80 body \"impl Tape\" --lang rs",
    "c80 body table/table.go::Table.Size",
    "c80 body Ledger.cs::Ledger.Fee",
    "c80 body src/lib.rs:1",
    "c80 body src/lib.rs:42 --max-lines 40",
    "c80 body src/lookup.rs::scan_entry_cells src/lookup.rs::Planner::cell_landed src/lookup.rs::Planner::steps --with-imports",
    "```",
    "",
    "Flags and guarantees:",
    "",
    "- **Bare-symbol targets & `--lang <id>`:** omit the file path (`c80 body collectUsageWindows`, `c80 body ShardCore::admit_writes --lang rs`, `c80 body \"impl Tape\" --lang rs`) to resolve uniquely across the workspace via `c80 find`. Whenever `>= 2` workspace matches exist, `c80 body` refuses strictly with exit `2` (`ambiguous-symbol`) listing copy-pasteable `<file>::<sym>` candidates (never guessing silently).",
    "- **Callables, non-callables, and Rust `impl` blocks:** resolves functions, methods, constructors, properties, structs, enums, traits, interfaces, classes, records, type aliases, modules, top-level constants/variables, and Rust `impl` blocks.",
    "- **Rust `impl`-block addressing & generic tolerance:** address inherent and trait `impl` blocks directly via `\"<file>::impl Type\"`, `\"<file>::impl<'a> Type<'a>\"`, `\"<file>::impl Trait for Type\"`, `\"<file>::Trait for Type\"`, bare workspace `\"impl Type\"` / `\"Trait for Type\"` with `--lang rs`, or `<file>:<impl-line>` from `c80 outline`. Non-`impl` Rust targets tolerate generic/lifetime arguments (e.g. `<file>::ResponseHead<'a>` resolves `struct ResponseHead<'a>`). Bare `<file>::Type` continues returning the `struct`/`enum` (with same-file `relatedImpls` hints), while duplicate `impl` blocks refuse honestly with `ambiguous-symbol`.",
    "- **Rust trait vs trait-impl method disambiguation:** `<file>::TraitName::method` prioritizes `trait TraitName`'s own declaration ahead of same-file `impl TraitName for Type` blocks across `body`, `callers`, `refs`, and `pack`. Address a specific trait-impl method directly via `\"<file>::Trait for Type::method\"` or `\"<file>::impl Trait for Type::method\"` (including generic/lifetime impls or bare queries with `--lang rs`); bare `<file>::impl Type` and `<file>::Trait for Type` still return the full `impl` block in `c80 body`.",
    "- **File-header / crate-root preamble slice (`<file>:1`) & honest I/O errors:** `<file>:1` (or any line inside a file's leading header region) extracts the top-of-file header slice as `kind: \"header\"`, `symbol: \"<header>\"` across Rust (`//!` docs, `#![...]` inner attributes, `use`/`extern crate`/`mod foo;` decls), TypeScript/JavaScript (leading comments, directives, `import`/`export ... from`), Go (build tags, `package`, `import`), Python (shebang, encoding/comments, module docstring, imports), and C# (leading comments, `#nullable`/`#pragma`, `using`, file-scoped `namespace`, `[assembly: ...]`), stopping strictly before outer docs/attributes attached to the first real declaration (preserving all symbol, import-line, and macro-invocation targeting). Non-`ENOENT` filesystem errors (such as `EACCES`) surface honestly instead of being disguised as `not-found`.",
    "- **Shell-safe `2200`-token default & shell-safe truncation:** `--budget <tokens>` defaults to `2200` tokens (`~8.8 KB`, `< 9.5 KB` / `< 10 KB` shell-safe ceiling; `--budget 0` remains an explicit unlimited escape hatch) and `--max-lines <n>` defaults to `0` (unlimited). Normal 100-180 line functions print unclipped while giant traits or multi-symbol batches truncate cleanly with `truncated: true`, `truncatedBy: \"budget\"`, and a shell-safe footer guiding toward `<file>:<line> --max-lines 80`, `c80 outline <file> --match <re>`, or smaller batches.",
    "- **Line-centered slicing for `<file>:<line>`:** when `<file>:<line>` lands deep inside an oversized function or `impl` block that truncates under `--budget` or `--max-lines`, `c80 body` centers a contiguous slice around the requested line (`startLine <= anchoredLine <= endLine`), keeps exact disk line numbers (and verbatim `--raw` code with zero injected comments), and prints a 1-line `... (lines omitted above; centered on L<n>, defined at L<m>)` preamble. Use `c80 body <file>:<line> --max-lines 40` to read a single match arm or narrow window inside a long handler without loading the whole function.",
    "- `--context <n>`: integer `0..20` (default `0`). When `> 0`, pads verbatim disk lines above and below the symbol span (and each Rust `#[cfg(...)]` `variants[]` arm independently, clamped to file bounds) and emits `symbolStartLine`/`symbolEndLine` so callers keep the exact declaration bounds inside the padded slice.",
    "- `--raw`: omits the `${ln} | ` line-number prefix in text mode so emitted code prints exact-whitespace disk lines ready to paste straight into `edit_file`.",
    "- **`--with-imports` + per-file batch deduplication:** attaches the file's top-of-file import/`use` slice (`imports`) in the same daemon round trip across all 5 languages (Rust `use`/`extern crate`, TS/JS `import`, Go `package` + `import`, Python `import`/`from`, C# `using`/`namespace`; capped at 120 lines; omitted when the file has no top-of-file imports). In batches with `>= 2` targets from the same canonical file, imports print once on the first resolved target and subsequent targets from that file emit `// imports for <relPath> shown above` with `importsDeduped: true` in JSON (avoiding repeated import bloat).",
    "- **Import lines, Rust `pub use` re-exports, wrapper/declarative macros, and sibling safety:** `<file>:<line>` on a top-of-file import/`use` line extracts that contiguous import statement as `kind: \"import\"`; Rust `pub use` barrel re-exports resolve through to the target definition and record `reexportedFrom`; Rust wrapper-macro items (`cfg_*! { ... }` top-level, `mod`-level, and inside-`impl`) resolve cleanly via `<file>::Type::method` and `<file>:<line>` (with real LSP symbols always winning); Rust declarative-macro invocations resolve via `<file>::MacroType` and `<file>:<line>` as `kind: \"macro\"` or `\"struct\"`, and `<file>::Type::method` falls back to same-file `macro_rules!` definitions declaring `fn <method>` (recording `macroGenerated` and refusing honestly when absent); and upward doc/attribute attachment stops at code so preceding compact one-line sibling methods are never over-captured.",
    "- **Docs and attributes preserved:** includes contiguous attached doc comments (`///`, `/** ... */`, `//`, `#`) and attributes/decorators (`#[derive(...)]`, `#[cfg(...)]`, `[Attribute]`, `@decorator`). Pass `--no-doc` to start at the declaration/attribute head instead.",
    "- **Rust `#[cfg(...)]` multi-arm `variants[]`:** when a Rust symbol has multiple `#[cfg(...)]`-gated arms sharing the exact same `qualifiedName` in one file (never `#[cfg_attr(...)]`), `c80 body` returns every arm in `variants[]` with each arm's own non-contiguous real 1-based line numbers instead of refusing `ambiguous-symbol`.",
    "- **Kind-tagged ambiguity refusal:** non-`#[cfg]` collisions or overloaded bare names refuse with exit `2` (`ambiguous-symbol`) listing kind-tagged `<file>:<line> [kind] (<label>)` candidates (such as [field] vs [method], [impl]) and append `; re-run with <file>:<line>` on same-file label collisions; re-run with `<file>::Type::method`, `<file>::Class.method`, Go `<file>::Type.Method`, C# `<file>::Type.Method(int)`, or `<file>:<line>`.",
    "- **Multi-file/multi-language batching & `--root <dir>`:** two or more targets isolate partial failures (exit `0` when at least one resolves; exit `2` only when all fail or the daemon refuses). Pass `--root <dir>` when running outside the workspace.",
    "",
    "## `c80 pack`: One-Shot Budgeted Working Set",
    "",
    "Pull a callable's editing context in one daemon round trip: target `body` + optional top-of-file `imports` + referenced `shapes` + direct workspace `reach` callees + production-first `callers` summary.",
    "",
    "```bash",
    "c80 pack <target> [--budget <tokens>] [--max-types <n>] [--max-lines <n>] [--max-callers <n>] [--context <n>] [--with-imports] [--no-shapes] [--no-reach] [--no-callers] [--no-tests] [--usages] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 pack src/cli/callersCore.ts::callersWithExtractor --with-imports",
    "c80 pack src/attributes.rs::Attributes::insert --no-tests --json",
    "c80 pack table/table.go::OpenTable --usages --context 2 --budget 4000",
    "c80 pack Ledger.cs::Ledger.Post --no-callers",
    "```",
    "",
    "Defaults and flags:",
    "",
    "- `--budget <tokens>`: shell-safe total token budget across the pack (default `2000`; `0` = unlimited with `budget.limitTokens: null`). Budgeted packs enforce a `9,500 B` (`< 10 KB`) serialized shell-safe ceiling so output never gets truncated by the agent shell cap.",
    "- `--max-types <n>`: max mined types to resolve into `shapes` (default `16`; `0` = unlimited).",
    "- `--max-lines <n>`: optional line cap on `body` (default `0`, unlimited).",
    "- `--max-callers <n>`: max incoming callers (default `15`, production callers sorted ahead of test callers).",
    "- `--context <n>`: integer `0..20` (default `0` for `body`; `--usages` windows default to `2` lines before and after each site when `--context` is omitted, or use the passed `n`).",
    "- `--with-imports`: includes the target file's top-of-file import/`use` slice (`imports`) immediately after `body`; drops whole as `{ section: \"imports\", cause: \"budget\" }` when a tight budget overflows.",
    "- `--no-tests`: excludes test callers before slicing to `--max-callers`. Combining `--no-tests` with `--no-callers` exits `0`, ignores `--no-tests` as a no-op, and appends a non-fatal warning to `meta.warnings[]`.",
    "- `--no-shapes`, `--no-reach`, `--no-callers`: omit those sections and skip the underlying LSP work completely.",
    "- `--usages`: opt-in workspace-only verbatim (un-dedented) call-site windows preserving exact on-disk indentation (default `2` lines of context, auto-extending up to `+8` extra lines on unclosed multi-line `(` or `{`) for direct `edit_file` pasting. Refused with exit `2` (`usage`) when combined with `--no-callers`.",
    "- `--root <dir>`: explicit workspace root override.",
    "",
    "Budget priority and honesty:",
    "",
    "- **Priority order, protected `--usages` reservation & `< 9.5 KB` cap:** items pack in priority order `body` -> `imports` -> `shapes` -> `reach` -> `callers` -> `usages`. When `--usages` is requested (without `--no-callers`), `pack` reserves a protected budget floor for `callers` + `usages` ahead of `shapes` (capping `shapes` consumption so giant transitive types can never starve `--usages`) and enforces the `9,500 B` shell-safe ceiling across `--budget <= 4000` (keeping `--budget 0` unlimited). Overflow items drop whole and appear in `budget.dropped[]` with explicit causes (`budget`, `max-types`, `ambiguous`, `not-found`, `truncated`).",
    "- Shared transitive type definitions are deduplicated across `shapes`.",
    "- `callers` preserves the `provenZero`, `--no-tests`, inactive Rust `#[cfg(feature)]` warnings, and workspace-only verbatim `--usages` honesty rules from `c80 callers`.",
    "",
    "## `c80 shape`: Bounded Cross-File Type Shapes",
    "",
    "Query type definitions before calling `read` on external source files.",
    "",
    "```bash",
    "c80 shape <TypeName|file::Type...> [--file <path|dir>|--lang <id>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 shape PutOptions --lang rs",
    "c80 shape src/lib.rs::PutOptions",
    "c80 shape DropCause --lang ts",
    "c80 shape Entry --lang cs",
    "c80 shape WriteBatch Entry CompressionType --lang go",
    "c80 shape Error --file src/lib.rs --root /path/to/repo",
    "c80 shape Options --file table/",
    "c80 shape table.Options --lang go",
    "```",
    "",
    "What `c80 shape` returns without confirmation reads:",
    "",
    "- **Inline `<file>::<Type>` targets & `--file <dir>` directory scoping:** pass `<file>::<Type>` directly in single or multi-file/cross-language batches (e.g. `c80 shape src/a.rs::Foo src/b.ts::Bar`) whenever the LHS has a recognized code file extension (preserving Go `pkg.Type` and Rust `mod::Type` paths cleanly; combining an inline file with a conflicting explicit `--file` refuses with exit `2` `usage`). Passing a directory to `--file <dir>` (e.g. `c80 shape Options --file table/`) narrows candidates to declarations inside that directory, infers the language inside the directory when `--lang` is omitted, and refuses `ambiguous-symbol` only when `>= 2` matches remain inside that directory.",
    "- **`--root <dir>` workspace preference and short `--lang` aliases:** `--root <dir>` resolves workspace queries from any working directory (matching `find`, `verify`, `outline`, `body`, `pack`, `callers`, `refs`, `stats`, `warm`, `status`, and `stop`). On Rust and Go ambiguity, `c80 shape` prefers candidates inside `--root` ahead of external out-of-root path dependencies (bypassed when `--file` explicitly targets an external path; duplicate in-`--root` declarations still refuse `ambiguous-symbol`). `--lang` accepts canonical IDs and case-insensitive short aliases: `rs` (`rust`), `ts` (`typescript`), `js` (`javascript`), `go`, `py` (`python`), and `cs` (`csharp`).",
    "- **Exact location & import:** workspace-relative `definedIn:definedLine` in text headers (canonical absolute `definedIn` in `--json`), 1-based declaration line, and ready-to-paste `importLine` when resolvable (including C# `using <Namespace>;`).",
    "- **Shell-safe `2200`-token default, root-field priority, and cross-batch deduplication:** default `--budget` is `2200` tokens (`~8.8 KB`, strictly `< 9.5 KB` / `< 10 KB` shell-safe ceiling) for both single-type queries and multi-type batches (explicit positive `--budget <n>` overrides; `--budget 0` remains an explicit unlimited escape hatch). Under tight budgets, `shape` guarantees the queried root type's declaration and fields survive ahead of transitive nested types and overflow inherent methods, appending a concise footer suggesting `c80 outline <file> --match <re>` or smaller batches when truncated. Multi-type batches share one transitive deduplication set across the batch, rendering shared nested types once and emitting `// <TypeName> (shown above)` on subsequent hits.",
    "- **Rust visibility, `#[cfg]`, derives, and cross-module inherent `impl`s:** preserves `#[derive(...)]` across doc comments/`#[cfg(...)]`/`#[allow(...)]`, keeps exact method visibility (`pub`, `pub(crate)`, `pub(super)`, `pub(in ...)`, or private) and leading `#[cfg(...)]` attributes (such as `#[cfg(test)]`), deduplicates identical `#[cfg(...)]` method signatures, and merges same-crate cross-module inherent `impl` methods annotated with `// in <relPath>` (skipping trait impls).",
    "- **Go full surface:** exported methods prioritized ahead of unexported helpers, struct fields preserved alongside methods, `pkg.Type` package-qualified lookup (e.g. `table.Options`, `options.CompressionType`), and package `const` enum variants for named scalar types (including `iota` blocks).",
    "- **TypeScript literal unions:** non-object type aliases and string/number/boolean literal unions render their full `type Name = ...` RHS instead of primitive prototype methods.",
    "- **C# (Roslyn) surface:** renders enum variants, nested subtypes, `partial` types across files in the same namespace, and `using <Namespace>;`, while skipping decompiled BCL metadata-as-source without polluting `dropped`.",
    "- **Batch resilience:** passing two or more type names renders sections separated by `---` (or JSON `batch: true` with `results[]`), exits `0` when at least one symbol resolves, and exits `2` only when every symbol fails or the daemon refuses.",
    "",
    "Do not re-read a file whose type shape `c80 shape` already returned; pull specific implementations with `c80 body` or `c80 pack`, or filter methods on huge structs with `c80 outline <file> --match <re>`. When a name collides across files or packages, re-run with `--file <path>` (or `pkg.Type` in Go).",
    "",
    "## `c80 callers`: Call Hierarchy, Blast Radius, Usages, and Reach",
    "",
    "Use `c80 callers` before changing a signature, deleting a helper, or tracing cross-module call sites. Accepts `<file>::<sym>`, `<file>:<line>`, or bare symbol names without a file path. When `c80 callers` succeeds cleanly, skip duplicate confirmation `rg`/`grep` calls.",
    "",
    "```bash",
    "c80 callers <target...> [--lang <id>] [--no-tests] [--usages] [--context <n>] [--reach] [--max-callers <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 callers collectUsageWindows --usages",
    "c80 callers <file>:<line>",
    "c80 callers src/core/dataShape.ts::walkDataShape --json",
    "c80 callers src/lib.rs::Type::method --no-tests --usages --context 2",
    "c80 callers \"src/s3.rs::S3Downloader for Sidecar::list_objects\"",
    "c80 callers src/ops.ts::alphaOp src/ops.ts::betaOp --usages",
    "c80 callers table/table.go::OpenTable --usages --reach",
    "c80 callers model.py::Class.method --no-tests",
    "c80 callers Ledger.cs::Ledger.Fee --no-tests --json",
    "```",
    "",
    "Flags:",
    "",
    "- **Bare-symbol targets & `--lang <id>`:** pass a bare symbol name without a file path (e.g. `c80 callers collectUsageWindows --usages`, `c80 callers ShardCore::admit_writes --lang rs`) to resolve uniquely across the workspace. If `>= 2` matches exist, refuses exit `2` (`ambiguous-symbol`) with copy-pasteable `<file>::<sym>` candidates.",
    "- **Rust trait vs trait-impl method disambiguation:** `<file>::TraitName::method` prioritizes `trait TraitName`'s own declaration ahead of same-file `impl TraitName for Type` blocks; address a specific trait-impl method directly via `\"<file>::Trait for Type::method\"` or `\"<file>::impl Trait for Type::method\"` (including bare `--lang rs` queries).",
    "- **Multi-target batching:** passing two or more targets runs over one warm daemon sync, separates text sections with `---`, returns `{ batch: true, results }` in `--json`, exits `0` when at least one target resolves, and exits `2` only when every target fails or the daemon refuses.",
    "- **Bare top-level parity:** bare `<file>::<sym>` resolves a top-level free function ahead of nested methods with the same name (matching `c80 body` and `c80 refs`), while member-vs-member collisions still refuse `ambiguous-symbol`.",
    "- **Rust `pub use` barrel re-exports:** resolves targets addressed through Rust `pub use` / `pub(crate) use` / `pub(super) use` barrels (direct, grouped, aliased, re-exported modules, associated members, and chained multi-hop re-exports) to the canonical declaration, records `reexportedFrom` (`(re-exported from <relPath>:<line>)` in text), and preserves full `provenZero` and inactive `#[cfg(feature)]` honesty.",
    "- **Production-first ordering:** workspace production callers always sort ahead of workspace test callers (ahead of external callers), and every entry carries `isTest`.",
    "- `--no-tests`: excludes test callers before slicing to `--max-callers` and reports `filteredTestCount` when any test callers were excluded.",
    "- `--usages`: opt-in verbatim (un-dedented) disk-indented call-site windows (`usages[]`) strictly filtered to files inside the canonical workspace root (zero extra `references()` calls unless passed), ready for direct exact-whitespace pasting into `edit_file`. Multi-line calls or blocks opening an unclosed `(` or `{` auto-extend `endLine` by up to `+8` extra lines (bounded by `maxChars` and file length) so closing delimiters stay visible.",
    "- `--context <n>`: lines of surrounding context before and after each `--usages` site (integer `0..20`, default `2`; refused with exit `2` `usage` without `--usages`).",
    "- `--reach`: opt-in direct workspace callee contracts (`reach[]` with `name`, `file`, `line`, `signature`). Off by default; zero callee definition hops run unless `--reach` is passed.",
    "- `--max-callers <n>`: caps incoming-call traversal (`truncated: true` if hit).",
    "- `--budget <tokens>`: shell-safe default is `2000` tokens (`~8 KB`, `<= 9,500 B` / `< 10 KB` ceiling; `--budget 0` = unlimited) across single-target and multi-target batch calls. Overflow drops trailing items whole in reverse priority (`reach` -> `usages` -> `inactiveCfgCandidates` -> `callers`) while keeping true workspace `blastCount`, setting `truncated: true`, and never emitting `provenZero: true`.",
    "- `--root <dir>`: explicit workspace root override.",
    "- `--wait-ready <ms>` / `--no-wait`: control cold-index wait behavior (default `45000` ms).",
    "- `--json`: returns the structured `CallersResult` (or `{ batch: true, results }`) envelope.",
    "",
    "Epistemic honesty:",
    "",
    "- `provenZero: true` is emitted **only** when `callHierarchyProvider` succeeded cleanly with 0 callers, 0 failed LSP requests, no truncation, no excluded test callers, 0 inactive `#[cfg(feature)]` candidates, and a linked workspace symbol (never on a Rust trait-impl method, detached/unlinked Rust file, or C# Roslyn).",
    "- **Rust trait-impl dispatch honesty (`rust-trait-impl-dispatch`):** when 0 direct callers exist on a method inside `impl Trait for Type`, `c80 callers` forces `provenZero: false` with `unverifiedReason` prefixed `rust-trait-impl-dispatch:` naming the trait and advising the trait-level query (`c80 callers <relPath>::<Trait>::<method>` or `c80 callers <Trait>::<method> --lang rs`), because generic `<T: Trait>` and `dyn Trait` calls dispatch through the trait. Inherent `impl Type` methods and `trait Trait` declarations keep `provenZero: true` when genuinely unused.",
    "- **Detached / unlinked Rust file honesty (`rust-detached-file`):** on a `.rs` file outside any loaded `Cargo.toml` workspace member or unlinked from the crate's `mod` graph, `c80 callers` exits `0` with `provenZero: false` and `unverifiedReason` prefixed `rust-detached-file:`.",
    "- **Inactive Rust `#[cfg(feature)]` detection:** in Cargo workspaces declaring optional non-default features, `c80 callers` scans `#[cfg(feature = \"...\")]` / `#[cfg_attr(...)]` blocks for call candidates invisible to default-feature `rust-analyzer`, surfaces them in `inactiveCfgCandidates[]` (with verbatim windows under `--usages`) plus a `--- inactive #[cfg(feature)] candidates ---` text section and a `meta.warnings[]` entry, and sets `provenZero: false` (naming the inactive feature(s) in `unverifiedReason`) whenever inactive candidates exist or the target definition itself is gated by an inactive `#[cfg(feature)]`.",
    "- When `--no-tests` excludes `>= 1` test callers and 0 production callers remain, `provenZero` is `false` with `unverifiedReason` naming the excluded test callers.",
    "- In C# (Roslyn), `callers` never emits `provenZero: true` (`provenZero: false` conservatively with `unverifiedReason` such as `roslyn-unverified-warm` or `roslyn-unrestored-project`) because Roslyn splits interface vs concrete call-hierarchy dispatch.",
    "- Whenever `callHierarchyProvider` is unsupported or an LSP request fails or times out, `provenZero` is `false` and `unverifiedReason` explains why. Never treat an unverified zero as proof that a symbol is unused.",
    "- Missing files or symbols refuse with exit `2` (`not-found` or `ambiguous-symbol`), never a zero-caller answer.",
    "",
    "## `c80 refs`: Workspace Symbol & Field References",
    "",
    "Use `c80 refs` whenever a refactor touches struct fields, enum variants, constants, types, or callables where call hierarchy alone cannot cover reads and writes. Emits the declaration window (`definitionWindow`) by default so field/constant renames become zero-read edits. Edit straight from the emitted verbatim windows and skip duplicate confirmation `rg`/`grep` calls when `c80 refs` succeeds cleanly.",
    "",
    "```bash",
    "c80 refs <target...> [--lang <id>] [--no-tests] [--no-def] [--context <n>] [--max-refs <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]",
    "c80 refs Options::BloomFalsePositive --lang go --context 2",
    "c80 refs celeriant_core/src/shard/sequencer.rs::ShardCore::seal_spare --no-tests",
    "c80 refs src/types.ts::Config::maxRetries src/types.ts::Config::label --json",
    "c80 refs table/table.go::Table::opts --context 2",
    "c80 refs models.py::EngineConfig::batch_limit --no-tests",
    "c80 refs Ledger.cs::Ledger.Fee --no-def",
    "```",
    "",
    "Targets, flags, and guarantees:",
    "",
    "- **Bare-symbol targets & `--lang <id>`:** omit the file path (`c80 refs Options::BloomFalsePositive --lang go`) to resolve uniquely across the workspace; `>= 2` matches refuse strictly with exit `2` (`ambiguous-symbol`) and copy-pasteable `<file>::<sym>` candidates.",
    "- **Rust trait vs trait-impl method disambiguation:** `<file>::TraitName::method` prioritizes `trait TraitName`'s own declaration ahead of same-file `impl TraitName for Type` blocks; address a specific trait-impl method directly via `\"<file>::Trait for Type::method\"` or `\"<file>::impl Trait for Type::method\"`.",
    "- **Declaration window (`definitionWindow`) & `--no-def`:** by default, `c80 refs` emits a verbatim disk-indented `definitionWindow` around the target's own declaration line (rendered first under `--- definition (<relPath>:<s-e>) ---`, using `--context <n>` and prioritized inside `--budget`). Pass `--no-def` to omit it. The declaration itself is NEVER counted in `refs[]`, `totalWorkspaceRefs`, `shownRefs`, or `provenZero`.",
    "- **Full symbol coverage across all 5 LSP languages:** resolves struct fields, enum variants, constants/statics, type aliases, types (structs, enums, classes, interfaces), and callables via `<file>::<Type>::<field>`, `<file>::<Type>.<field>`, `<file>::<sym>`, `<file>:<line>`, or bare symbols across Rust, Go, TypeScript/JavaScript, Python, and C# (Roslyn). Anchors the LSP cursor on the declaration identifier token and refuses ambiguous bare names with exit `2` (`ambiguous-symbol`).",
    "- **Rust `pub use` barrel re-exports:** resolves targets addressed through Rust `pub use` / `pub(crate) use` / `pub(super) use` barrels (direct, grouped, aliased, re-exported modules, associated members, and chained multi-hop re-exports) to the canonical declaration, records `reexportedFrom` (`(re-exported from <relPath>:<line>)` in text), and preserves `definitionWindow`, `provenZero`, and inactive `#[cfg(feature)]` honesty.",
    "- **Multi-target batching:** passing two or more targets runs over one warm daemon sync, separates text sections with `---`, returns `{ batch: true, results }` in `--json`, exits `0` when at least one target resolves, and exits `2` only when every target fails or the daemon refuses.",
    "- **Workspace-only, production-first, and `--no-tests`:** excludes the declaration itself and out-of-workspace references (`externalCount`), sorts workspace production sites ahead of test sites (every `refs[]` entry carries `isTest`), and with `--no-tests` excludes test refs before slicing to `--max-refs` (reporting `filteredTestCount`).",
    "- **Verbatim disk-indented context windows + multi-line extension:** `--context <n>` (integer `0..20`, default `1` line above and below each reference site) emits un-dedented verbatim disk indentation in `windows[]` ready for direct exact-whitespace `edit_file` pasting, auto-extending `endLine` by up to `+8` extra lines when the reference line opens an unclosed `(` or `{` (multi-line calls, `match` blocks, or struct literals).",
    "- **Shell-safe defaults & `--root <dir>`:** `--budget <tokens>` defaults to `2000` tokens (`~8 KB`, `< 10 KB` shell cap; `--budget 0` unlimited) and `--max-refs <n>` defaults to `25`. Overflow drops trailing windows whole and reports `truncated: true` with `totalWorkspaceRefs` vs `shownRefs`. Pass `--root <dir>` when running outside the workspace. Every `c80 refs` call is recorded by `c80 stats`.",
    "",
    "Epistemic honesty:",
    "",
    "- `provenZero: true` is emitted **only** when `references()` succeeded cleanly with 0 workspace refs, 0 failed LSP requests, `truncated: false`, zero `--no-tests` exclusions, 0 inactive `#[cfg(feature)]` candidates, a linked workspace symbol (not a Rust trait-impl method or detached/unlinked Rust file), and non-C# Roslyn.",
    "- **Rust trait-impl dispatch honesty (`rust-trait-impl-dispatch`):** when 0 direct workspace refs exist on a method inside `impl Trait for Type`, `c80 refs` forces `provenZero: false` with `unverifiedReason` prefixed `rust-trait-impl-dispatch:` advising the trait-level `c80 refs` query.",
    "- **Detached / unlinked Rust file honesty (`rust-detached-file`):** on a `.rs` file outside any loaded `Cargo.toml` workspace member or unlinked from the module graph, `c80 refs` preserves `definitionWindow`, exits `0`, and emits `provenZero: false` with `unverifiedReason` prefixed `rust-detached-file:`.",
    "- **Inactive Rust `#[cfg(feature)]` detection:** in Cargo workspaces with optional non-default features, `c80 refs` surfaces inactive feature-gated reference candidates in `inactiveCfgCandidates[]` (with verbatim windows), prints a `--- inactive #[cfg(feature)] candidates ---` text section, appends a warning to `meta.warnings[]`, and sets `provenZero: false` with `unverifiedReason` naming the inactive feature(s).",
    "- When `--no-tests` excludes `>= 1` test ref and 0 production refs remain, `provenZero` is `false` with `unverifiedReason` reporting the excluded test refs.",
    "- In C# (Roslyn), `refs` conservatively emits `provenZero: false` with `unverifiedReason` (matching `c80 callers`).",
    "",
    "## `c80 verify`, `c80 stats`, and Daemon Lifecycle",
    "",
    "- `c80 verify <file...> [--remediate] [--root <dir>] [--actor <id>] [--json] [--wait-ready <ms>] [--no-wait]`: plain `verify` runs the native compiler (`cargo check`, `go test -c`, `tsc`, `pyright`, `dotnet build`) with zero LSP startup. Multi-file invocations (`c80 verify src/a.rs src/b.rs`) deduplicate compiler runs per `(languageId, projectRoot)`, attribute diagnostics and optional `--remediate` per target file, emit `BatchVerifyResult` (`{ batch: true, results }`) in `--json` and `---`-separated sections in text (keeping single-file output 100% backward-compatible), and enforce fail-closed exit codes (`2` if any target refused or crashed > `1` if any target has compiler diagnostics > `0` only when all targets are clean). Accepts `--root <dir>` uniformly with every workspace-scoped verb (`find`, `shape`, `outline`, `body`, `pack`, `callers`, `refs`, `stats`, `warm`, `status`, `stop`). Add `--remediate` to attach per-file LSP remediation across all 5 languages (real member signatures, Cargo feature hints, deterministic qualification edits).",
    "- `c80 stats [--root <dir>] [--actor <id>] [--since <iso|duration>] [--recent <n>] [--reset] [--json]`: dumps end-of-session in-memory usage stats stored inside `c80d` recording `find`, `outline`, `body`, `pack`, `shape`, `callers`, `refs`, `verify`, and `warm` calls across the main agent and all subagents sharing the repo daemon. All 9 recorded commands accept `--actor <id>` directly (avoiding `C80_AGENT_ID=...` shell env-var prefixes that break prefix-match auto-approval); actor attribution precedence is explicit `--actor <id>` > `C80_AGENT_ID` > `ANTIGRAVITY_CONVERSATION_ID` > `CLAUDE_CODE_SESSION_ID` > `CLAUDE_SESSION_ID` > `CODEX_THREAD_ID` > `OPENCODE_SESSION_ID` > `local` (while on `c80 stats`, `--actor <id>` filters reported entries). Strictly in-memory with zero disk writes and zero telemetry; never spawns `c80d` (reports `running: false` when stopped) and never records itself. `--reset` returns the snapshot and clears counters atomically.",
    "- `c80 warm [--root <dir>] [--lang <id>] [--actor <id>] [--json]`: starts `c80d` and pre-warms language servers (Rust/`rs`, Go/`go`, TypeScript/`ts`, JavaScript/`js`, Python/`py`, C#/`cs`).",
    "- `c80 status [--root <dir>] [--json]`: inspects daemon PID, version (`result.version`), socket path, loaded extractors, and active idle timeout (`idleMs`) without spawning or restarting a daemon.",
    "- `c80 stop [--root <dir>] [--json]`: stops `c80d`, wipes in-memory stats, and reaps all child language servers cleanly.",
    "- **Upfront `--root <dir>` directory validation:** all 9 query, verify, and warm commands validate up front that `--root <dir>` exists and is a directory before resolving targets or spawning `c80d`, immediately returning exit `2` (`not-found`: `root directory not found: ...` or `root path is not a directory: ...`) when a path is missing or unmounted inside a sandbox. `c80 status`, `c80 stats`, and `c80 stop` remain strictly non-spawning and tolerate cleaned-up `--root` directories cleanly.",
    "- **Sandbox PID-namespace lock resilience & bounded 1-shot disconnect retry:** `c80d` and restart locks record the Linux PID namespace (`ns` alongside `pid`) and probe cross-namespace sockets with a bounded grace (`CROSS_NS_SOCKET_WAIT_MS`) instead of stalling on dead namespace-local PID collisions across ephemeral sandbox PID namespaces. Query and warm RPCs execute a bounded one-shot retry (at most 1 retry) only on pre-reply transient socket/daemon disconnects (never retrying RPC errors or timeouts, and never spawning on `status`/`stats`/`stop`); if the retry still disconnects, `c80` appends a hint to run one unsandboxed `c80 warm --root <dir>` first when running parallel calls inside a sandbox that tears down background processes on exit.",
    "- **Automatic version-mismatch restart & 30-min idle timeout:** when a newer `c80` CLI connects to an older or version-mismatched `c80d`, `c80` automatically stops and restarts `c80d` at the current version (while `status`, `stats`, and `stop` remain strictly non-spawning). `c80d` defaults to `1800000` ms (30 min) idle timeout (observable via `c80 status --json` `idleMs`), overridable via `C80_IDLE_MS`.",
    "- **Zero-mutation bounded multi-workspace Rust discovery:** downward workspace auto-discovery skips `spikes/`, `scratch/`, and `sessions/` (case-insensitively) alongside build/vendor directories, skips lockless nested crates without an existing `Cargo.lock`, caps downward auto-discovered Rust roots at `4` (prioritizing depth-1 workspaces ahead of standalone locked crates), and passes `--locked` to `rust-analyzer` so `c80` never mutates or creates `Cargo.lock` files in untouched or standalone lockless crates. Explicit file paths and `--root <subcrate>` still target any crate directly.",
    "",
    "## C# (Roslyn) Offline Setup",
    "",
    "`c80` discovers Roslyn offline with zero network calls in priority order:",
    "",
    "1. `C80_ROSLYN_BIN` (executable apphost) or `C80_ROSLYN_DLL` (`.dll` launched via `dotnet`).",
    "2. `roslyn-language-server` on `PATH` or `~/.dotnet/tools` (one-time install: `dotnet tool install --global roslyn-language-server --prerelease`).",
    "3. Installed VS Code / Cursor / Antigravity `ms-dotnettools.csharp-*` `.roslyn/` server (highest numeric semver).",
    "",
    "Workspaces load `.slnx`, `.sln`, or standalone `.csproj` projects automatically and warn if NuGet dependencies are unrestored.",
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
