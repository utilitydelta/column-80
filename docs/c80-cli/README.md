# `c80`

Offline local LSP CLI for coding agents (Claude Code, AGY, Codex). Gives your agent bounded cross-file type shapes, real call-hierarchy callers, and compiler-directed verification across **Rust, Go, TypeScript/JavaScript, and Python** (plus zero-LSP `verify` for C#), with zero VS Code dependency.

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

Install the `SKILL.md` into your repo so Claude Code or AGY knows the CLI, then paste the 2-line pointer into `CLAUDE.md` or `AGENTS.md`:

```bash
c80 skill --install
```

Print the full skill or just the 2-line pointer without writing files:

```bash
c80 skill
c80 skill --pointer
```

Why the 2-line pointer matters: in controlled benchmarks, `SKILL.md` alone triggered in **28%** (`5/18`) of runs. Adding these two lines to `CLAUDE.md` or `AGENTS.md` lifted adoption to **100%** (`6/6`):

```markdown
- Before reading external source files for types, fields, derives, methods, or imports, run `c80 shape <TypeName...> --lang <lang>` (use `--file <path>` or Go `pkg.Type` on collisions).
- Before refactoring signatures or tracing callers across files, run `c80 callers <file>::<symbol> [--usages] [--reach]` and treat zero callers as proven only when `provenZero` is true.
```

## Commands

### `c80 shape`: Bounded cross-file type slices (~300 tokens, ~100ms warm)

```bash
c80 shape PutOptions --lang rust
c80 shape table.Options WriteBatch CompressionType --lang go
c80 shape DropCause CallersResult --lang typescript --json
c80 shape Error --file src/lib.rs
```

Returns `file:line`, struct fields, transitive nested field types under `--budget` (default `600` tokens), Rust `#[derive(...)]`, Go exported-first methods + `const` enum variants, TypeScript literal unions, and the exact `import` line. Multi-symbol batch queries share one warm daemon sync and never abort the rest of the batch on a single miss.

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
