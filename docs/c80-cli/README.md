# `c80`

Offline local LSP CLI for coding agents (Claude Code, AGY, Codex). Replaces full-file reads with file outlines (`outline`), surgical symbol bodies (`body`), one-shot function packs (`pack`), bounded cross-file type shapes (`shape`), real call-hierarchy callers (`callers`), and compiler-directed verification (`verify`) across **Rust, Go, TypeScript/JavaScript, and Python** (plus zero-LSP `verify` for C#), with zero VS Code dependency.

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
- Before full-file reads, orient with `c80 outline <file...>`, extract symbols with `c80 body <file>::<sym>`, gather full function context with `c80 pack <file>::<fn>`, and inspect types with `c80 shape <TypeName...> --lang <lang>` (use `--file <path>` or Go `pkg.Type` on collisions).
- Before refactoring signatures or tracing callers across files, run `c80 callers <file>::<symbol> [--usages] [--reach]` and treat zero callers as proven only when `provenZero` is true.
```

## Commands

### `c80 outline`: File structural skeleton

```bash
c80 outline src/cli/shapeCore.ts --exported
c80 outline src/attributes.rs --depth 1
c80 outline table/table.go model.py --json
```

Returns 1-based `L<start>-L<end>` spans, body-stripped signatures, and first-line doc comments (including Python docstrings) while filtering local variables, imports, and anonymous callbacks. Defaults to `--depth 2` and `--budget 0` (unlimited), supports `--exported` filtering and multi-file batching, and prints addressing-ready `qualifiedName` values that round-trip straight into `c80 body` and `c80 callers`.

### `c80 body`: Surgical symbol extraction

```bash
c80 body src/core/dataShape.ts::walkDataShape
c80 body src/attributes.rs::Attributes::insert --no-doc
c80 body table/table.go::Table.Size model.py::Order.total
```

Extracts only the exact 1-based line-numbered source span for callables and non-callables (`struct`, `enum`, `trait`, `interface`, `class`, type aliases, modules, top-level constants) via `<file>::<symbol>` or `<file>:<line>`. Defaults to `--max-lines 0` (unlimited) with attached doc comments and attributes/decorators preserved (`--no-doc` omits leading docs), supports multi-file/multi-language batching, and refuses colliding bare names with `ambiguous-symbol`.

### `c80 pack`: One-shot budgeted working set

```bash
c80 pack src/cli/callersCore.ts::callersWithExtractor
c80 pack src/attributes.rs::Attributes::insert --json
c80 pack table/table.go::OpenTable --usages --budget 8000
```

Returns a function's `body`, mined parameter/return/body `shapes` (deduplicated across transitive defs), direct workspace `reach` callees, and `callers` summary in one warm daemon call. Frontier defaults are `--budget 12000` (`0` = unlimited), `--max-types 16`, `--max-lines 0` (unlimited), and `--max-callers 50`. Use `--no-shapes`, `--no-reach`, or `--no-callers` to skip sections completely; `--usages` adds workspace-only call-site windows (refused with `--no-callers`). Priority trimming (`body` -> `shapes` -> `reach` -> `callers` -> `usages`) drops whole items and records every drop in `budget.dropped[]`.

### `c80 shape`: Bounded cross-file type slices

```bash
c80 shape PutOptions --lang rust
c80 shape table.Options WriteBatch CompressionType --lang go
c80 shape DropCause CallersResult --lang typescript --json
c80 shape Error --file src/lib.rs
```

Returns `file:line`, struct fields, transitive nested field types under `--budget` (default `4000` tokens), Rust `#[derive(...)]`, Go exported-first methods + `const` enum variants, TypeScript literal unions, and the exact `import` line. Multi-symbol batch queries share one warm daemon sync and never abort the rest of the batch on a single miss.

### `c80 callers`: Call-hierarchy blast radius, workspace usages, and callee reach

```bash
c80 callers src/core/dataShape.ts::walkDataShape --usages
c80 callers src/lib.rs::Attributes::insert --json
c80 callers table/table.go::OpenTable --usages --reach
c80 callers model.py::Order.total --max-callers 50
```

- **Epistemic honesty:** `provenZero: true` is emitted only when `callHierarchyProvider` succeeded cleanly with 0 callers, 0 failed LSP requests, and no truncation. Capability absence, LSP failure, or unmapped caller URIs set `provenZero: false` with `unverifiedReason`; hitting `--max-callers` sets `provenZero: false` and `truncated: true`.
- **Workspace-only `--usages`:** call-site context windows are strictly filtered to files inside the canonical workspace root (external dependencies and symlink escapes are excluded).
- **Opt-in `--reach`:** resolves direct workspace callee signatures only when requested (zero callee definition hops when omitted).

### `c80 verify` and daemon lifecycle

```bash
c80 verify src/lib.rs [--remediate]
c80 warm [--lang <id>]
c80 status
c80 stop
```

`c80` auto-spawns a per-repo local daemon (`c80d`) over a `0700` Unix socket / Windows named pipe, syncs on-disk edits without unfiltered `fs.watch`, and idle-reaps automatically. Plain `c80 verify` runs the project's native compiler with zero LSP startup.

## Local Toolchain Requirements

`c80` runs 100% offline after setup and uses the language toolchains already installed on your machine:

- **Rust:** `rust-analyzer` and `cargo` on `PATH`
- **Go:** `gopls` and `go` on `PATH`
- **TypeScript / JavaScript:** project-local `node_modules/typescript` (in-process Language Service)
- **Python:** bundled `pyright` dependency (auto-detects project `.venv`)
- **C# (`c80 verify`):** `dotnet` SDK >= 8 on `PATH`

## Measured Impact

Across 44 controlled frontier runs (`agy` + `gemini-4-hydrogen-medium`, plus live `neon` dogfooding) on real Rust, Go, and TypeScript repos graded by held-out compilers and test suites:

- **-60% lines read** (median `297L` vs `744L`; **-97% on Rust**)
- **-29% total input tokens** (**-50% on TypeScript**)
- **-17% peak context window** (`28.8k` vs `34.7k`)
- **-23% tool calls** (`17` vs `22`)
- **0 compile failures** across active runs (vs `7/18` Control)

Full benchmark methodology and negative results: [cli-benchmark-results.md](https://github.com/utilitydelta/column-80/blob/main/docs/cli-benchmark-results.md).

## License

Apache-2.0. Built from the VS-Code-free core of [Column 80](https://github.com/utilitydelta/column-80).
