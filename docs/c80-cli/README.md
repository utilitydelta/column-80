# `c80`

Offline local LSP CLI for coding agents (Claude Code, AGY, Codex). Replaces full-file reads with shell-safe file outlines (`outline`), surgical symbol bodies (`body`), one-shot function packs (`pack`), bounded cross-file type shapes (`shape`), production-first call-hierarchy callers (`callers`), workspace symbol and field references (`refs`), compiler-directed verification (`verify`), and in-memory session usage stats (`stats`) across **Rust, Go, TypeScript/JavaScript, Python, and C# (Roslyn)**, with zero VS Code dependency and zero telemetry.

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

Install `SKILL.md` into your repo (`.claude/skills/c80/SKILL.md` and `.agents/skills/c80/SKILL.md`), or print the skill and pointer without writing files:

```bash
c80 skill --install
c80 skill
c80 skill --pointer
```

Why the 2-line pointer matters: in controlled benchmarks, `SKILL.md` alone triggered in **28%** (`5/18`) of runs. Adding these two lines to `CLAUDE.md` or `AGENTS.md` lifted adoption to **100%** (`6/6`):

```markdown
- Before full-file reads, inspect types first with `c80 shape <TypeName...> --lang <lang>` (`--file <path>` or Go `pkg.Type` on collisions), orient with `c80 outline <file...> --exported --depth 1`, batch symbol reads with `c80 body <file>::<sym...> [--with-imports] [--context <n>]`, or pull a function's editing context with `c80 pack <file>::<fn> [--with-imports]`.
- Before refactoring signatures or tracing callers/fields, run `c80 callers <file>::<symbol> [--no-tests] [--usages] [--reach]` or `c80 refs <file>::<Type>::<field|sym> [--no-tests]` (edit straight from verbatim windows; skip confirmation grep when they succeed; treat 0 results as proven only when `provenZero` is true), and check edits with `c80 verify <file> --remediate`.
```

## Commands

### `c80 outline`: File structural skeleton

```bash
c80 outline src/cli/shapeCore.ts --exported --depth 1
c80 outline src/attributes.rs --budget 0
c80 outline table/table.go Ledger.cs --json
```

Returns 1-based `L<start>-L<end>` spans, body-stripped signatures, and first-line doc comments (including Python docstrings and C# XML `<summary>`) while filtering local variables, imports, and anonymous callbacks. Defaults to `--depth 2` and a shell-safe `--budget 2000` tokens (`~8 KB`, staying below the 10 KB shell-output ceiling across single files and multi-file batches). When the default budget overflows, progressive compaction runs in deterministic order (`docs-trimmed` -> `docs-omitted` -> `depth-collapsed` -> `truncated`) with honest `compaction` metadata and footer; explicit `--depth` is never silently collapsed, explicit positive `--budget <n>` truncates trailing top-level symbols whole without mutating retained items, and `--budget 0` emits unlimited output. Supports `--exported` across all 5 languages and prints addressing-ready `qualifiedName` values that round-trip straight into `c80 body` and `c80 callers`.

### `c80 body`: Surgical symbol extraction

```bash
c80 body src/core/dataShape.ts::walkDataShape --with-imports --context 2 --raw
c80 body src/attributes.rs::Attributes::insert --no-doc
c80 body table/table.go::Table.Size Ledger.cs::Ledger.Fee
```

Extracts only the exact 1-based line-numbered source span for callables and non-callables (`struct`, `enum`, `trait`, `interface`, `class`, `record`, properties, type aliases, modules, top-level constants) via `<file>::<symbol>` or `<file>:<line>`. Defaults to `--max-lines 0` (unlimited) and `--context 0` with attached doc comments and attributes/decorators preserved (`--no-doc` omits leading docs). Pass `--context <n>` (`0..20`) to pad verbatim disk lines above and below each span (including per-arm Rust `#[cfg(...)]` `variants[]`, emitting `symbolStartLine`/`symbolEndLine`), `--raw` to omit `${ln} | ` prefixes for direct exact-whitespace `edit_file` pasting, and `--with-imports` to include the file's top-of-file import/`use` slice in the same daemon round trip across all 5 languages. Supports multi-file/multi-language batching and returns every arm of multi-arm Rust `#[cfg(...)]` declarations in `variants[]` with real non-contiguous 1-based line numbers instead of refusing `ambiguous-symbol` (non-`#[cfg]` collisions still refuse).

### `c80 pack`: One-shot budgeted working set

```bash
c80 pack src/cli/callersCore.ts::callersWithExtractor --with-imports
c80 pack src/attributes.rs::Attributes::insert --no-tests --json
c80 pack table/table.go::OpenTable --usages --context 2 --budget 4000
```

Returns a function's `body`, optional top-of-file `imports` (`--with-imports`), mined parameter/return/body `shapes` (deduplicated across transitive defs), direct workspace `reach` callees, and production-first `callers` summary in one warm daemon call. Shell-safe defaults are `--budget 2000` (`0` = unlimited), `--max-callers 15`, `--max-types 16`, `--max-lines 0` (unlimited), and `--context 0` for `body` (`0..20`; `--usages` defaults to `2` lines before/after when `--context` is omitted). Use `--no-tests` to exclude test callers before slicing (refused with `--no-callers`); use `--no-shapes`, `--no-reach`, or `--no-callers` to skip sections completely; `--usages` adds opt-in workspace-only verbatim (un-dedented) call-site windows ready for direct `edit_file` pasting (refused with `--no-callers`). Priority trimming (`body` -> `imports` -> `shapes` -> `reach` -> `callers` -> `usages`) drops whole items and records every drop in `budget.dropped[]`.

### `c80 shape`: Bounded cross-file type slices

```bash
c80 shape PutOptions --lang rust
c80 shape table.Options WriteBatch CompressionType --lang go
c80 shape DropCause CallersResult --lang typescript --json
c80 shape Entry --lang csharp
c80 shape Error --file src/lib.rs
```

Returns workspace-relative `file:line` text headers (canonical absolute `definedIn` in `--json`), struct/class fields, transitive nested field types under `--budget` (default `4000` tokens), Rust `#[derive(...)]` + `#[cfg(...)]` method dedupe, Go exported-first methods + `pkg.Type` + `const` enum variants, TypeScript literal unions, C# enum variants + nested subtypes + `partial` classes (skipping BCL metadata-as-source cleanly), and the exact `import` / `using` line. Multi-symbol batch queries share one warm daemon sync and never abort the rest of the batch on a single miss.

### `c80 callers`: Call-hierarchy blast radius, workspace usages, and callee reach

```bash
c80 callers src/core/dataShape.ts::walkDataShape --usages --context 2
c80 callers src/lib.rs::Attributes::insert --no-tests --json
c80 callers table/table.go::OpenTable --usages --reach
c80 callers Ledger.cs::Ledger.Fee --no-tests
```

- **Production-first ordering & `--no-tests`:** workspace production callers sort strictly ahead of workspace test callers (ahead of external callers), with `isTest` marked on every entry. `--no-tests` excludes test callers before slicing to `--max-callers` and reports `filteredTestCount`.
- **Epistemic honesty:** `provenZero: true` is emitted only when `callHierarchyProvider` succeeded cleanly with 0 callers, 0 failed LSP requests, no truncation, and no `--no-tests` exclusions. Excluding test callers via `--no-tests` when 0 production callers remain sets `provenZero: false` with an explicit `unverifiedReason`. In C# (Roslyn), `provenZero` is always conservatively `false` because Roslyn splits interface vs concrete call-hierarchy dispatch.
- **Workspace-only verbatim `--usages` & `--context <n>`:** opt-in verbatim (un-dedented) disk-indented call-site windows are strictly filtered to files inside the canonical workspace root (zero extra `references()` calls unless passed) and ready for direct exact-whitespace `edit_file` pasting. `--context <n>` (`0..20`, default `2`) sets lines before and after each site and refuses without `--usages`.
- **Opt-in `--reach`:** resolves direct workspace callee signatures only when requested (zero callee definition hops when omitted).

### `c80 refs`: Workspace symbol and field references

```bash
c80 refs celeriant_core/src/shard/sequencer.rs::ShardCore::seal_spare --no-tests
c80 refs table/table.go::Table::opts --context 2
c80 refs src/types.ts::Config::maxRetries --json
c80 refs models.py::EngineConfig::batch_limit --no-tests
c80 refs Ledger.cs::Ledger.Fee
```

- **Non-callables and callables across all 5 languages:** resolves struct fields, enum variants, constants/statics, type aliases, structs/enums/classes/interfaces, and callables via `<file>::<Type>::<field>`, `<file>::<Type>.<field>`, `<file>::<sym>`, or `<file>:<line>` across Rust, Go, TypeScript/JavaScript, Python, and C# (Roslyn).
- **Verbatim disk-indented windows & shell-safe defaults:** defaults to `--budget 2000` tokens (`< 10 KB` shell cap; `--budget 0` unlimited), `--max-refs 25`, and `--context 1` (`0..20`), emitting un-dedented verbatim disk lines in `windows[]` ready for direct `edit_file` pasting.
- **Workspace-only, production-first, and `--no-tests`:** excludes the declaration itself and out-of-workspace references (`externalCount`), sorts production sites ahead of test sites, and excludes test sites before slicing when `--no-tests` is passed (`filteredTestCount`).
- **Epistemic honesty:** `provenZero: true` is emitted only when `references()` succeeded cleanly with 0 workspace refs, 0 failed LSP requests, no truncation, zero `--no-tests` exclusions, and non-C# Roslyn. Excluding test refs via `--no-tests` when 0 production refs remain sets `provenZero: false` with `unverifiedReason`; C# (Roslyn) stays conservatively `provenZero: false`.

### `c80 stats`: Local in-memory session stats

```bash
c80 stats
c80 stats --actor <id> --since 30m --recent 10
c80 stats --reset --json
```

Reports end-of-session usage stats held strictly **in memory** inside `c80d` (zero disk writes, zero network telemetry) recording `outline`, `body`, `pack`, `shape`, `callers`, `refs`, `verify`, and `warm` calls across the main agent and every subagent sharing the repo daemon. Actor attribution runs inside each `c80` client process (`C80_AGENT_ID` -> `ANTIGRAVITY_CONVERSATION_ID` -> `CLAUDE_CODE_SESSION_ID` -> `CLAUDE_SESSION_ID` -> `CODEX_THREAD_ID` -> `OPENCODE_SESSION_ID` -> `local`). Querying `c80 stats` never spawns `c80d` (exits `0` with `running: false` when stopped) and never records itself. `--reset` atomically snapshots and clears counters; `c80 stop` or idle reap wipes memory automatically.

### `c80 verify` and daemon lifecycle

```bash
c80 verify src/lib.rs [--remediate]
c80 warm [--lang <id>]
c80 status
c80 stop
```

`c80` auto-spawns a per-repo local daemon (`c80d`) over a `0700` Unix socket / Windows named pipe, syncs on-disk edits without unfiltered `fs.watch`, and idle-reaps after **30 min (`1800000` ms)** by default (overridable via `C80_IDLE_MS`, exposed as `idleMs` in `c80 status --json`). Plain `c80 verify` runs the project's native compiler (`cargo check`, `go test -c`, `tsc`, `pyright`, `dotnet build`) with zero LSP startup; `--remediate` attaches per-file LSP remediation across all 5 languages.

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

Full benchmark methodology and negative results: [cli-benchmark-results.md](https://github.com/utilitydelta/column-80/blob/main/docs/cli-benchmark-results.md).

## License

Apache-2.0. Built from the VS-Code-free core of [Column 80](https://github.com/utilitydelta/column-80).
