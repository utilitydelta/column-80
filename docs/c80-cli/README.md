# `c80`

Offline local LSP CLI for coding agents (Claude Code, AGY, Codex). Replaces full-file reads and path-hunting greps with zero-filepath symbol discovery (`find`), shell-safe file and directory outlines (`outline`), surgical symbol bodies (`body`), one-shot function packs (`pack`), bounded cross-file type shapes (`shape`), production-first call-hierarchy callers (`callers`), workspace symbol and field references (`refs`), compiler-directed verification (`verify`), and in-memory session usage stats (`stats`) across **Rust, Go, TypeScript/JavaScript, Python, and C# (Roslyn)**, with zero VS Code dependency and zero telemetry.

## Install

Requires Node.js >= 22.

```bash
npm install -g @utilitydelta/c80
```

Verify the install:

```bash
c80 --version
```

## 10-Second Agent Setup

### Google Antigravity (macOS, Linux, Windows — Sandbox-Safe)

Antigravity's terminal sandbox intentionally blocks Unix socket connects (`EPERM` on macOS Seatbelt), host config directories, and out-of-container pipes. Install `@utilitydelta/c80` globally first (avoid ephemeral `npx`, which cleans up its cache path), then install the native Antigravity plugin once from a normal terminal so agents use `c80` over a local stdio MCP server without weakening the sandbox:

```bash
c80 antigravity install
```

That writes `~/.gemini/config/plugins/c80/` (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md`, `skills/c80/SKILL.md`), exposing 9 read-only navigation/inspection tools (`c80_find`, `c80_outline`, `c80_body`, `c80_pack`, `c80_shape`, `c80_callers`, `c80_refs`, `c80_status`, `c80_stats`, each annotated `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`) plus `c80_warm` (starts the local daemon) and `c80_verify` (runs project native compiler checks), backed by the warm local `c80d` daemon. Remove it cleanly with `c80 antigravity uninstall`. Restart Antigravity or run `agy plugin list` to verify. You can also run `c80 mcp` directly with any MCP-compatible client.

### Repo-Local Skill Install (Claude Code, Codex, OpenCode)

Install `SKILL.md` into your repo (auto-detecting `.claude` vs `.agents`, or pass `--target auto|all|claude|agents`), or print the skill and pointer without writing files:

```bash
c80 skill --install
c80 skill --install --target auto
c80 skill
c80 skill --pointer
```

Why the 2-line pointer matters: in controlled benchmarks, `SKILL.md` alone triggered in **28%** (`5/18`) of runs. Adding these two lines to `CLAUDE.md` or `AGENTS.md` lifted adoption to **100%** (`6/6`):

```markdown
- On multi-file tasks, unknown filepaths, large files (>500 lines), or cross-file types, prefer `c80` over `Read`/`grep`/`sed` (pass `--actor <id>` for stats attribution): locate symbols with `c80 find <Symbol...>`, batch types with `c80 shape <Type...> --lang <lang>`, orient with `c80 outline <file|dir> --match <re>` (or `--all`), read with `c80 body <target...> --with-imports`, or pack context with `c80 pack <file>::<fn> --with-imports`.
- On cross-file refactors, name collisions, or struct-field renames (skip trivial 1-file unique-name edits), use `c80 callers <target...> --usages [--context <n>] [--no-tests] [--reach]` or `c80 refs <target...> [--context <n>] [--no-tests]` (edit straight from verbatim windows; check `provenZero` & inactive `#[cfg]`), then run `c80 verify <file> --remediate`.
```

## Commands

### `c80 find`: Zero-filepath symbol discovery

```bash
c80 find collectUsageWindows
c80 find ClusterVNodeStartup ApiV2Plugin ApiErrors AllSubscription --lang cs
c80 find ShardCore --kind struct --file shard/
c80 find wake --lang rs --kind macro
c80 find OpenTable WriteBatch --lang go --max-results 10
```

Batched workspace-only symbol lookup across all 5 LSP languages (`rust-analyzer`, `gopls`, TypeScript/JavaScript `getNavigateToItems`, `pyright`, and Roslyn `workspace/symbol`), replacing `rg -l` definition hunts when file paths are unknown. Auto-detects workspace languages when `--lang` is omitted (merging deterministically across multi-language repos), filters strictly inside the canonical workspace root (skipping `.git/`, `target/`, `node_modules/`, `bin/`, `obj/`, `.venv/`, `vendor/`, Cargo/Go caches, and Roslyn metadata-as-source), queries Rust workspaces with `#` (`all_symbols` mode, preventing default `only_types` fuzzy type shadowing of `impl` methods, functions, constants, and macros while keeping `c80 shape`'s `only_types` fast path untouched), classifies Rust `macro_rules!` / `macro` definitions as `kind: "macro"` (`--kind macro`), supports `--kind <kinds>` and `--file <path|substr>` filters, ranks exact matches and production files ahead of substring/test hits, and prints single-line disk signatures (`<= 160` chars) with copy-pasteable `<relPath>::<qualifiedName>` targets. Defaults to `--max-results 20` and a shell-safe `--budget 2000` tokens (`< 9.5 KB` / `< 10 KB` ceiling; `--budget 0` remains an explicit unlimited escape hatch while truncation footers guide toward `--file`, `--kind`, or smaller batches). Multi-query batches (`<query...>`) share one daemon sync, separate sections with `---`, return `{ batch: true, results }` in `--json`, accept `--actor <id>`, and record into `c80 stats`.

### `c80 outline`: File & directory structural skeleton

```bash
c80 outline src/cli/shapeCore.ts --exported --depth 1
c80 outline src/shard/sequencer.rs --match "fed|truncate|rewind|Flight"
c80 outline src/cli --exported --depth 1
c80 outline table/table.go Ledger.cs --kind struct,class,fn --json
```

When a default-size outline cannot fit every summary, symbols come first and whole summaries fill the bytes left, functions before data and exported symbols before private ones. The footer says how many were left out (`47 of 71 doc summaries omitted`), and `--json` carries `compaction.docsShown` and `docsTotal`. Pass `--no-doc` to leave summaries out and spend the whole budget on symbols.

Returns 1-based `L<start>-L<end>` spans, body-stripped signatures, and doc comment summaries (whole sentences from the first paragraph, up to 240 characters, including Python docstrings and C# XML `<summary>`) while filtering local variables, private imports, and anonymous callbacks. Pass `--match <regex>` (case-insensitive JS `RegExp` matched against `name`/`qualifiedName`/`signature`) and/or `--kind <kinds>` (`fn`, `method`, `struct`, `enum`, `trait`, `interface`, `class`, `type`, `const`, `field`, `module`, `macro`, `reexport`, `function`, `impl`) to filter **before** `--budget` compaction without collapsing nested `impl`/`class` children when `--depth` is omitted (retaining enclosing containers and exiting `0` cleanly on zero matches). Passing one or more directories (`c80 outline <dir...>`) recursively summarizes workspace-owned code files across all 5 languages (skipping build/vendor/generated files, production-first sorted, `60`-file cap with `omittedFiles`, defaulting to `--exported --depth 1`; pass `--all` to include non-exported symbols) under a shared shell-safe `2000`-token (`< 9.5 KB`) budget using grouped compact summaries before dropping trailing files. Public barrel re-exports in Rust (`pub use`, `pub(crate) use`, `pub(super) use`) and TypeScript/JavaScript (`export { ... } from`, `export * from`) stay in the outline as `kind: "reexport"`, `exported: true` so barrel `mod.rs` and `index.ts` files never come back empty. Rust wrapper-macro visibility (`cfg_*! { ... }` top-level, `mod`-level, and inside-`impl`, such as `cfg_net!` and `cfg_not_wasip1!`) lexically surfaces macro-wrapped items into the outline tree with zero duplicates (real LSP symbols always win, `macro_rules!` definition bodies are excluded, and inherent `impl` `--exported` propagation includes wrapped `pub` methods). When an unfiltered `outline` (no `--match`/`--kind`) on a `.rs` file has `0` active symbols on the host target while containing inactive `#[cfg(...)]`, `#![cfg_attr(...)]`, or `cfg_if!` item declarations, `outline` sets `inactiveCfgHint: true`, appends a warning to `meta.warnings[]`, and prints `(0 active symbols; file contains inactive #[cfg(...)] items)` instead of a silent empty body. Defaults to `--depth 2` and a shell-safe `--budget 2000` tokens (`~8 KB`, staying below the 10 KB shell-output ceiling across single files, directories, and multi-file batches). Avoid `--budget 0` on large files: unlimited output overflows the 10 KB shell-truncation cap, so reserve `--budget 0` as an explicit unlimited escape hatch for small files; compaction/omission footers guide toward `--match <re>`, `--kind <kinds>`, `--exported`, or targeting a subdirectory. When the default budget overflows, progressive compaction runs in deterministic order (`docs-trimmed` -> `docs-omitted` -> `depth-collapsed` -> `truncated`) with honest `compaction` metadata and footer; explicit `--depth` is never silently collapsed and explicit positive `--budget <n>` truncates trailing top-level symbols whole without mutating retained items. Supports `--exported`, `--root <dir>`, and `--actor <id>` across all 5 languages and prints addressing-ready `qualifiedName` values that round-trip straight into `c80 body`, `c80 callers`, and `c80 refs`.

#### `--comments`: what each function says about itself, for indexing tools

```bash
c80 outline src/queue.ts src/head.rs --all --json --comments
c80 outline src --all --depth 6 --json --comments
```

`--comments` covers only the symbols outline returns. For a complete index pass `--all --depth 6`. At the directory default of depth 1, methods are left out.

For programs that build an index, not for agents reading code. Each symbol may gain three fields, left out when empty:

- `docText`: the whole attached doc comment, markers stripped, line and paragraph breaks kept, no length cap. It attaches the way `doc` does. In TypeScript and JavaScript, a declaration with no JSDoc also takes the `//` run directly above it.
- `bodyComments`: on functions, methods and constructors, the comments at the body's own depth, one entry per comment line, in source order. Comments inside an `if`, loop, match arm, closure, nested function or call argument are left out, and so is the docstring. In Python the line decides: a comment trailing a body-level line (`if x:  # note`, `g(a,  # note`) counts.
- `isTest`: `true` when the symbol's declaration line is test code by the rules `--no-tests` uses: test files and folders in every language, plus `#[test]` and `#[cfg(test)]` items in Rust and test-attributed methods and classes in C#. It is never `false`.

The output is never compacted or truncated, and a directory returns every supported file instead of stopping at 60. Generated files (`.d.ts`, `.pb.go`, `.g.cs`) and skipped folders stay out. A file that fails in a batch carries its own `error` while the rest succeed.

Exits `2` with a `usage` error without `--json`, with `--no-doc`, or with a positive `--budget`.

### `c80 body`: Surgical symbol extraction

```bash
c80 body collectUsageWindows
c80 body "src/tape.rs::impl Tape" "src/tcp.rs::AsyncWrite for TcpStream<B>"
c80 body "src/s3.rs::S3Downloader for Sidecar::list_objects"
c80 body "impl Tape" --lang rs
c80 body src/lib.rs:1
c80 body src/lib.rs:42 --max-lines 40
c80 body src/core/dataShape.ts::walkDataShape --with-imports --context 2 --raw
c80 body src/attributes.rs::Attributes::insert --no-doc
c80 body src/lookup.rs::scan_entry_cells src/lookup.rs::Planner::cell_landed --with-imports
c80 body table/table.go::Table.Size Ledger.cs::Ledger.Fee --budget 2200
```

Extracts only the exact 1-based line-numbered source span for callables, non-callables (`struct`, `enum`, `trait`, `interface`, `class`, `record`, properties, type aliases, modules, top-level constants), and Rust `impl` blocks via `<file>::<symbol>`, `<file>:<line>`, or bare-symbol targets without a file path (with optional `--lang <id>`, resolving uniquely across the workspace or refusing exit `2` `ambiguous-symbol` with copy-pasteable `<file>::<sym>` candidates). Address Rust inherent and trait `impl` blocks directly via `"<file>::impl Type"`, `"<file>::impl<'a> Type<'a>"`, `"<file>::impl Trait for Type"`, `"<file>::Trait for Type"`, bare `"impl Type"` (`--lang rs`), or `<file>:<impl-line>` from `c80 outline`; `<file>::TraitName::method` prioritizes `trait TraitName`'s declaration ahead of same-file `impl TraitName for Type` blocks across `body`, `callers`, `refs`, and `pack`, while `"<file>::Trait for Type::method"` or `"<file>::impl Trait for Type::method"` addresses a specific trait-impl method cleanly; non-`impl` Rust targets tolerate generic/lifetime arguments (`<file>::ResponseHead<'a>` resolves `struct ResponseHead<'a>`), bare `<file>::Type` keeps returning the `struct`/`enum` (with same-file `relatedImpls` hints), and duplicate `impl` blocks refuse honestly. `<file>:1` (or any line inside the top-of-file header region) extracts the leading file-header / crate-root preamble slice as `kind: "header"`, `symbol: "<header>"` across Rust (`//!`, `#![...]`, `use`/`extern crate`/`mod foo;`), TypeScript/JavaScript (leading comments, directives, `import`/`export ... from`), Go (build tags, `package`, `import`), Python (shebang, encoding/comments, module docstring, imports), and C# (leading comments, `#nullable`/`#pragma`, `using`, file-scoped `namespace`, `[assembly: ...]`), stopping strictly before outer doc comments or attributes attached to the first real declaration; non-`ENOENT` filesystem errors (such as `EACCES`) surface honestly instead of being disguised as `not-found`. Uses a shell-safe default `--budget 2200` tokens (`~8.8 KB`, `< 9.5 KB` / `< 10 KB` shell cap; `--budget 0` remains an explicit unlimited escape hatch) and `--max-lines 0` (unlimited), truncating giant traits or multi-symbol batches cleanly with `truncated: true`, `truncatedBy: "budget"`, and a shell-safe footer guiding toward `<file>:<line> --max-lines 80`, `c80 outline <file> --match <re>`, or smaller batches while keeping attached doc comments and attributes/decorators preserved (`--no-doc` omits leading docs, and upward attachment stops at code so preceding compact one-line sibling methods are never over-captured). When `<file>:<line>` lands deep inside an oversized function or `impl` block that truncates under `--budget` or `--max-lines`, line-centered slicing centers a contiguous slice around the requested line (`startLine <= anchoredLine <= endLine`), preserves exact disk line numbers and verbatim `--raw` output, and prints a 1-line omitted-above preamble; run `c80 body <file>:<line> --max-lines 40` to read a single match arm or window inside a long handler without pulling the entire function. `<file>:<line>` on top-of-file import/`use` lines extracts that contiguous import statement as `kind: "import"`; Rust `pub use` re-exports resolve through to the target definition (`reexportedFrom`); Rust wrapper-macro items (`cfg_*! { ... }` top-level, `mod`-level, and inside-`impl`) resolve cleanly via `<file>::Type::method` and `<file>:<line>` (LSP symbols always win); and Rust declarative-macro invocations (`monotonic_seq!`, `define_id!`, `disk_start_pos!`) resolve via `<file>::MacroType` and `<file>:<line>` as `kind: "macro"` or `"struct"`, with `<file>::Type::method` falling back to same-file `macro_rules!` definitions declaring `fn <method>` (`macroGenerated`, refusing honestly when absent). Pass `--context <n>` (`0..20`) to pad verbatim disk lines above and below each span (including per-arm Rust `#[cfg(...)]` `variants[]`, emitting `symbolStartLine`/`symbolEndLine`), `--raw` to omit `${ln} | ` prefixes for direct exact-whitespace `edit_file` pasting, `--with-imports` to include the file's top-of-file import/`use` slice in the same daemon round trip across all 5 languages (deduplicated per canonical file across batches: the first symbol prints the imports and subsequent same-file symbols emit `// imports for <relPath> shown above` with `importsDeduped: true`), `--actor <id>` for stats attribution, and `--root <dir>` when running outside the workspace. Supports multi-file/multi-language batching and returns every arm of multi-arm Rust `#[cfg(...)]` declarations in `variants[]` with real non-contiguous 1-based line numbers instead of refusing `ambiguous-symbol`; non-`#[cfg]` collisions refuse with kind-tagged `<file>:<line> [kind] (<label>)` candidates (such as `[field]` vs `[method]`, `[impl]`) and append `; re-run with <file>:<line>` on same-file collisions.

### `c80 pack`: One-shot budgeted working set

```bash
c80 pack src/cli/callersCore.ts::callersWithExtractor --with-imports
c80 pack src/attributes.rs::Attributes::insert --no-tests --json
c80 pack table/table.go::OpenTable --usages --context 2 --budget 4000
```

Returns a function's `body`, optional top-of-file `imports` (`--with-imports`), mined parameter/return/body `shapes` (deduplicated across transitive defs), direct workspace `reach` callees, and production-first `callers` summary in one warm daemon call. Shell-safe defaults are `--budget 2000` (`0` = unlimited), `--max-callers 15`, `--max-types 16`, `--max-lines 0` (unlimited), and `--context 0` for `body` (`0..20`; `--usages` defaults to `2` lines before/after when `--context` is omitted and auto-extends up to `+8` extra lines on unclosed multi-line `(` or `{`).

Use `--no-tests` to exclude test callers before slicing: combining `--no-tests` with `--no-callers` exits `0`, ignores `--no-tests`, and appends a non-fatal warning to `meta.warnings[]`. Use `--no-shapes`, `--no-reach`, or `--no-callers` to skip sections completely.

Pass `--usages` for opt-in workspace-only verbatim (un-dedented) call-site windows ready for direct `edit_file` pasting (refused exit `2` with `--no-callers`). Priority trimming (`body` -> `imports` -> `shapes` -> `reach` -> `callers` -> `usages`, with `--usages` reserving a protected budget floor for `callers` + `usages` ahead of `shapes` so giant transitive types can never starve usage windows) drops whole items, records every drop in `budget.dropped[]`, enforces a `9,500 B` (`< 10 KB`) serialized shell-safe ceiling on budgeted packs (`--budget <= 4000`; `--budget 0` remains unlimited), and surfaces inactive Rust `#[cfg(feature)]` warnings carried from `c80 callers`.

### `c80 shape`: Bounded cross-file type slices

```bash
c80 shape PutOptions --lang rs
c80 shape src/lib.rs::Error
c80 shape Options --file table/
c80 shape table.Options WriteBatch CompressionType --lang go
c80 shape DropCause CallersResult --lang ts --root /path/to/repo --json
c80 shape Entry --lang cs
c80 shape Order --lang rs --no-doc
```

Doc comments show what each method does when choosing one to call: `shape` prints the doc summary beside each method, field and enum variant, and above each type. Pass `--no-doc` to leave them out. Docs only use budget left after the types, fields and methods, so they never displace one; raise `--budget` to see more. Methods declared in another file, a name declared twice, and the values of a C# enum get none.

Accepts inline `<file>::<Type>` targets (single and multi-file/cross-language batches whenever the LHS has a recognized code file extension, preserving Go `pkg.Type` and Rust `mod::Type` paths while refusing exit `2` `usage` if combined with a conflicting explicit `--file`), `--file <path|dir>` (when `<dir>` is a directory, narrows candidates to declarations inside that directory, infers the language inside the directory when `--lang` is omitted, and refuses `ambiguous-symbol` only when `>= 2` matches remain inside that directory), `--root <dir>` from any working directory (preferring in-`--root` workspace candidates ahead of external out-of-root path dependencies on Rust and Go ambiguity, bypassed when `--file` explicitly targets an external path while duplicate in-`--root` declarations still refuse `ambiguous-symbol`), `--actor <id>`, and case-insensitive short `--lang` aliases (`rs` -> `rust`, `ts` -> `typescript`, `js` -> `javascript`, `go`, `py` -> `python`, `cs` -> `csharp`). Returns workspace-relative `file:line` text headers (canonical absolute `definedIn` in `--json`), struct/class fields, transitive nested field types under `--budget` (shell-safe default `2200` tokens / `< 9.5 KB` for both single-type queries and multi-type batches; explicit positive `--budget <n>` overrides; `--budget 0` remains an explicit unlimited escape hatch while truncation footers suggest `c80 outline <file> --match <re>` or smaller batches), root-type declaration and field priority ahead of transitive nested types and overflow inherent methods, cross-batch deduplication (`// <TypeName> (shown above)`), Rust `#[derive(...)]` + exact method visibility (`pub`, `pub(crate)`, `pub(super)`, private) + `#[cfg(...)]` fidelity + same-crate cross-module inherent `impl` methods (`// in <relPath>`), Go exported-first methods + `pkg.Type` + `const` enum variants, TypeScript literal unions, C# enum variants + nested subtypes + `partial` classes (skipping BCL metadata-as-source cleanly), and the exact `import` / `using` line. Multi-symbol batch queries share one warm daemon sync and never abort the rest of the batch on a single miss.

### `c80 callers`: Call-hierarchy blast radius, workspace usages, and callee reach

```bash
c80 callers collectUsageWindows --usages
c80 callers src/core/dataShape.ts::walkDataShape --usages --context 2
c80 callers src/ops.ts::alphaOp src/ops.ts::betaOp --usages
c80 callers src/lib.rs::Attributes::insert --no-tests --json
c80 callers table/table.go::OpenTable --usages --reach
c80 callers Ledger.cs::Ledger.Fee --no-tests
```

- **Bare-symbol targets & `--lang <id>`:** pass a bare symbol without a file path (with optional `--lang <id>`) to resolve uniquely across the workspace, strictly refusing `>= 2` collisions with exit `2` (`ambiguous-symbol`) and copy-pasteable `<file>::<sym>` candidates.
- **Rust trait vs trait-impl method disambiguation:** `<file>::TraitName::method` prioritizes `trait TraitName`'s declaration ahead of same-file `impl TraitName for Type` blocks; address a specific trait-impl method cleanly via `"<file>::Trait for Type::method"` or `"<file>::impl Trait for Type::method"` (including bare `--lang rs` queries).
- **Batched targets, `--budget <tokens>`, & bare-name parity:** accepts one or more `<target...>` arguments (`{ batch: true, results }` in `--json`, `---` section separators in text; exits `0` when at least one resolves). `--budget <tokens>` defaults to a shell-safe `2000` tokens (`<= 9,500 B` / `< 10 KB` ceiling; `--budget 0` = unlimited) across single-target and batched calls, dropping trailing `reach` -> `usages` -> `inactiveCfgCandidates` -> `callers` whole while keeping true `blastCount`, marking `truncated: true`, and never emitting `provenZero: true`. Bare `<file>::<sym>` prefers top-level free functions over nested methods (matching `c80 body` and `c80 refs`), while member-vs-member collisions still refuse `ambiguous-symbol` with kind-tagged callable candidates (such as `[method]` / `[function]`) and `; re-run with <file>:<line>` on same-file collisions.
- **Rust `pub use` barrel re-exports:** resolves targets addressed through Rust `pub use` / `pub(crate) use` / `pub(super) use` barrels (direct, grouped, aliased, re-exported modules, associated members, and chained multi-hop re-exports) to the canonical declaration, records `reexportedFrom` (`(re-exported from <relPath>:<line>)` in text), and preserves full `provenZero` and inactive `#[cfg(feature)]` honesty.
- **Production-first ordering & `--no-tests`:** workspace production callers sort strictly ahead of workspace test callers (ahead of external callers), with `isTest` marked on every entry. `--no-tests` excludes test callers before slicing to `--max-callers` and reports `filteredTestCount`.
- **Epistemic honesty (`rust-trait-impl-dispatch`, `rust-detached-file`, inactive `#[cfg(feature)]`):** `provenZero: true` is emitted only when `callHierarchyProvider` succeeded cleanly with 0 callers, 0 failed LSP requests, no truncation, no `--no-tests` exclusions, 0 inactive `#[cfg(feature)]` candidates, and a linked workspace symbol. On a Rust `impl Trait for Type` method with 0 direct callers, `c80 callers` forces `provenZero: false` with `unverifiedReason` prefixed `rust-trait-impl-dispatch:` advising the trait-level query (inherent `impl Type` methods and `trait Trait` declarations keep `provenZero: true`). On a detached or unlinked `.rs` file outside any loaded `Cargo.toml` workspace member or crate `mod` graph, `c80 callers` exits `0` with `provenZero: false` and `unverifiedReason` prefixed `rust-detached-file:`. In Rust Cargo workspaces declaring optional non-default features, `c80 callers` surfaces inactive feature-gated call candidates in `inactiveCfgCandidates[]` (with verbatim windows under `--usages`), prints a `--- inactive #[cfg(feature)] candidates ---` section, appends a warning to `meta.warnings[]`, and sets `provenZero: false` whenever inactive candidates exist or the target definition itself is feature-gated. Excluding test callers via `--no-tests` when 0 production callers remain sets `provenZero: false` with an explicit `unverifiedReason`. In C# (Roslyn), `provenZero` is always conservatively `false` because Roslyn splits interface vs concrete call-hierarchy dispatch.
- **Workspace-only verbatim `--usages` & `--context <n>`:** opt-in verbatim (un-dedented) disk-indented call-site windows are strictly filtered to files inside the canonical workspace root (zero extra `references()` calls unless passed) and ready for direct exact-whitespace `edit_file` pasting. Multi-line calls or blocks opening an unclosed `(` or `{` auto-extend `endLine` by up to `+8` extra lines (bounded by `maxChars` and file length). `--context <n>` (`0..20`, default `2`) sets lines before and after each site and refuses without `--usages`.
- **Opt-in `--reach`:** resolves direct workspace callee signatures only when requested (zero callee definition hops when omitted).

### `c80 refs`: Workspace symbol and field references

```bash
c80 refs Options::BloomFalsePositive --lang go --context 2
c80 refs celeriant_core/src/shard/sequencer.rs::ShardCore::seal_spare --no-tests
c80 refs src/types.ts::Config::maxRetries src/types.ts::Config::label --json
c80 refs table/table.go::Table::opts --context 2
c80 refs models.py::EngineConfig::batch_limit --no-tests
c80 refs Ledger.cs::Ledger.Fee --no-def
```

- **Bare-symbol targets & `--lang <id>`:** omit the file path (with optional `--lang <id>`) to resolve uniquely across the workspace, refusing `>= 2` matches with exit `2` (`ambiguous-symbol`) and copy-pasteable `<file>::<sym>` candidates.
- **Rust trait vs trait-impl method disambiguation:** `<file>::TraitName::method` prioritizes `trait TraitName`'s declaration ahead of same-file `impl TraitName for Type` blocks; address a specific trait-impl method directly via `"<file>::Trait for Type::method"` or `"<file>::impl Trait for Type::method"`.
- **Declaration window (`definitionWindow`) & `--no-def`:** emits a verbatim disk-indented `definitionWindow` around the target's declaration line at the top (`--- definition (<relPath>:<s-e>) ---`) by default so field and constant renames require zero follow-up file reads; pass `--no-def` to omit it. Never counted in `refs[]`, `totalWorkspaceRefs`, `shownRefs`, or `provenZero`.
- **Non-callables and callables across all 5 languages + batching:** resolves struct fields, enum variants, constants/statics, type aliases, structs/enums/classes/interfaces, and callables via `<file>::<Type>::<field>`, `<file>::<Type>.<field>`, `<file>::<sym>`, `<file>:<line>`, or bare symbols across Rust, Go, TypeScript/JavaScript, Python, and C# (Roslyn). Accepts multiple `<target...>` arguments in one warm daemon sync (`{ batch: true, results }` in `--json`, `---` in text).
- **Rust `pub use` barrel re-exports:** resolves targets addressed through Rust `pub use` / `pub(crate) use` / `pub(super) use` barrels (direct, grouped, aliased, re-exported modules, associated members, and chained multi-hop re-exports) to the canonical declaration, records `reexportedFrom` (`(re-exported from <relPath>:<line>)` in text), and preserves `definitionWindow`, `provenZero`, and inactive `#[cfg(feature)]` honesty.
- **Verbatim disk-indented windows, multi-line auto-extension & shell-safe defaults:** defaults to `--budget 2000` tokens (`< 10 KB` shell cap; `--budget 0` unlimited), `--max-refs 25`, and `--context 1` (`0..20`), emitting un-dedented verbatim disk lines in `windows[]` ready for direct `edit_file` pasting and auto-extending `endLine` by up to `+8` extra lines on unclosed `(` or `{`.
- **Workspace-only, production-first, and `--no-tests`:** excludes the declaration itself and out-of-workspace references (`externalCount`), sorts production sites ahead of test sites, and excludes test sites before slicing when `--no-tests` is passed (`filteredTestCount`).
- **Epistemic honesty (`rust-trait-impl-dispatch`, `rust-detached-file`, inactive `#[cfg(feature)]`):** `provenZero: true` is emitted only when `references()` succeeded cleanly with 0 workspace refs, 0 failed LSP requests, no truncation, zero `--no-tests` exclusions, 0 inactive `#[cfg(feature)]` candidates, a linked workspace symbol, and non-C# Roslyn. On a Rust `impl Trait for Type` method with 0 direct workspace refs, `c80 refs` forces `provenZero: false` with `unverifiedReason` prefixed `rust-trait-impl-dispatch:` advising the trait-level query. On a detached or unlinked `.rs` file outside any loaded `Cargo.toml` workspace member or module graph, `c80 refs` preserves `definitionWindow`, exits `0`, and emits `provenZero: false` with `unverifiedReason` prefixed `rust-detached-file:`. In Rust Cargo workspaces with optional non-default features, inactive feature-gated matches surface in `inactiveCfgCandidates[]` (with verbatim windows), a `--- inactive #[cfg(feature)] candidates ---` section, and `meta.warnings[]`, forcing `provenZero: false`. Excluding test refs via `--no-tests` when 0 production refs remain sets `provenZero: false` with `unverifiedReason`; C# (Roslyn) stays conservatively `provenZero: false`.

### `c80 stats`: Local in-memory session stats

```bash
c80 stats
c80 stats --actor <id> --since 30m --recent 10
c80 stats --reset --json
```

Reports end-of-session usage stats held strictly **in memory** inside `c80d` (zero disk writes, zero network telemetry) recording `find`, `outline`, `body`, `pack`, `shape`, `callers`, `refs`, `verify`, and `warm` calls across the main agent and every subagent sharing the repo daemon. All 9 recorded commands accept `--actor <id>` directly (avoiding `C80_AGENT_ID=...` shell env-var prefixes that break prefix-match auto-approval in coding-agent harnesses); actor attribution runs inside each `c80` client process with precedence `--actor <id>` -> `C80_AGENT_ID` -> `ANTIGRAVITY_CONVERSATION_ID` -> `CLAUDE_CODE_SESSION_ID` -> `CLAUDE_SESSION_ID` -> `CODEX_THREAD_ID` -> `OPENCODE_SESSION_ID` -> `local` (while on `c80 stats`, `--actor <id>` filters reported entries). Querying `c80 stats` never spawns `c80d` (exits `0` with `running: false` when stopped) and never records itself. `--reset` atomically snapshots and clears counters; `c80 stop` or idle reap wipes memory automatically.

### `c80 verify` and daemon lifecycle

```bash
c80 verify src/a.rs src/b.rs [--remediate] [--root <dir>] [--actor <id>]
c80 warm [--root <dir>] [--lang <id>] [--actor <id>]
c80 status [--root <dir>]
c80 stop [--root <dir>]
```

`c80` auto-spawns a per-repo local daemon (`c80d`) over a `0700` Unix socket / Windows named pipe, uses PID-namespace-aware lock directories (`ns` alongside `pid`, with bounded cross-namespace socket probing so ephemeral sandbox PID namespaces never stall on dead namespace-local PID collisions), executes a bounded one-shot retry (at most 1 retry) only on pre-reply transient socket/daemon disconnects (never retrying RPC errors or timeouts, and appending a hint to run one unsandboxed `c80 warm --root <dir>` first when running parallel calls inside a sandbox that tears down background processes on exit), automatically restarts stale or version-mismatch `c80d` daemons when a newer CLI connects (while `status`, `stats`, and `stop` stay strictly non-spawning and tolerate cleaned-up `--root` paths cleanly; `c80 status --json` reports `result.version`), syncs on-disk edits without unfiltered `fs.watch`, and idle-reaps after **30 min (`1800000` ms)** by default (overridable via `C80_IDLE_MS`, exposed as `idleMs` in `c80 status --json`). All 9 query, verify, and warm commands perform upfront `--root <dir>` directory validation before resolving targets or spawning `c80d`, immediately returning exit `2` (`not-found`: `root directory not found: ...` or `root path is not a directory: ...`) on missing or unmounted sandbox paths. Downward multi-workspace Rust discovery stays zero-mutation and bounded: it skips `spikes/`, `scratch/`, and `sessions/` (case-insensitively) alongside build/vendor dirs, skips lockless nested crates without an existing `Cargo.lock`, caps downward auto-discovered Rust roots at `4` (preferring depth-1 workspaces before standalone locked crates), and passes `--locked` to `rust-analyzer` so `c80` never mutates or creates `Cargo.lock` files in untouched or standalone lockless crates (explicit file paths and `--root <subcrate>` still target any crate directly). Every workspace-scoped verb (`find`, `shape`, `verify`, `outline`, `body`, `pack`, `callers`, `refs`, `stats`, `warm`, `status`, `stop`) accepts `--root <dir>`, and `--lang` accepts canonical IDs plus short aliases (`rs`, `ts`, `js`, `go`, `py`, `cs`). Plain `c80 verify <file...>` accepts one or more files, runs the project's native compiler (`cargo check`, `go test -c`, `tsc`, `pyright`, `dotnet build`) with zero LSP startup, deduplicates compiler runs per `(languageId, projectRoot)` across multi-file batches (`BatchVerifyResult` `{ batch: true, results }` in `--json`, `---` sections in text, 100% backward-compatible on single files), enforces fail-closed exit codes (`2` if any target refused/crashed > `1` if any target has compiler diagnostics > `0` when all are clean), and attaches per-file LSP remediation across all 5 languages when `--remediate` is passed.

## Local Toolchain Requirements

`c80` runs 100% offline after setup and uses the language toolchains already installed on your machine:

- **Rust:** `rust-analyzer` and `cargo` on `PATH`
- **Go:** `gopls` and `go` on `PATH`
- **TypeScript / JavaScript:** project-local `node_modules/typescript` (in-process Language Service)
- **Python:** bundled `pyright` dependency (auto-detects project `.venv`)
- **C# (Roslyn):** `dotnet` SDK plus offline Roslyn server discovery in order: `C80_ROSLYN_BIN` or `C80_ROSLYN_DLL`, `roslyn-language-server` on `PATH` / `~/.dotnet/tools` (`dotnet tool install --global roslyn-language-server --prerelease`), or an existing VS Code / Cursor / Antigravity `ms-dotnettools.csharp-*` `.roslyn/` installation. Opens `.slnx`, `.sln`, or standalone `.csproj` workspaces automatically (NuGet `roslyn-language-server` needs the `.NET 10.0` runtime; `.slnx` needs `.NET SDK >= 9.0.200`; classic `.sln`/`.csproj` works on `.NET SDK >= 8` with a compatible Roslyn DLL).

## Measured Impact

Across 48 controlled frontier runs (`agy` + `gemini-4-hydrogen-medium`, 12 tasks across 4 real Rust, Go, and TypeScript repos, graded by held-out compilers and test suites):

- **-72.7% lines read** (median `168L` vs `615L`)
- **-23.5% median total input tokens** (`190.8k` vs `249.4k`; **-27.9%** across standard RS/GO/TS tasks)
- **-21.7% tool steps** (`9.0` vs `11.5`)
- **-18.2% peak context window** (`27.7k` vs `33.9k`)
- **-17.8% wall time** (`52.5s` vs `63.8s`)
- **24/24 pass** (`100%` holdout pass rate)

## License

Apache-2.0. Built from the VS-Code-free core of [Column 80](https://github.com/utilitydelta/column-80).
