# Release Post: `c80` `v0.5.0`

**Title:**
> `c80`: a local LSP CLI for coding agents (no MCP, zero disk index)

**Body:**

`c80` is an offline CLI that replaces ripgrep for coding agents on multi-file codebases. On large feature builds and refactors it cuts fresh input tokens by 14% to 28% and completion time by 11% to 21%. Cheaper runs, faster work, less context rot before compaction.

Every time an agent needs a type from another file, renames a struct field, or changes a signature, ripgrep drags it through 3 to 10 file reads. `c80` (`v0.5.0`, Apache-2.0) puts a ~530 KB offline Node CLI in front of a warm local language server (`rust-analyzer`, `gopls`, TypeScript, `pyright`, and standalone C# Roslyn). No VS Code. No MCP schema tax. Zero index files on disk.

Plain CLI commands, no `(line, col)` guessing:

```bash
c80 outline src/shard/mod.rs --exported --depth 1
c80 body src/shard/protocol.rs::ShardSnapshot --with-imports
c80 shape ShardSnapshot ShardStatus Refusal ReplicatedRefusal --lang rs
c80 callers src/shard/sequencer.rs::ShardCore::admit_writes --usages --context 3
c80 refs table/table.go::Options::BloomFalsePositive
c80 verify src/util.rs --remediate
```

## Why c80

- **Compiler truth across files and dependencies.** `c80 shape` walks nested types across your repo and external crates/modules (`~/.cargo/registry`, Go modules, `node_modules`, `.venv`, Roslyn assemblies) with Rust `#[derive]`, Go `const` enums, TS literal unions, and exact imports intact. Batching deduplicates shared types to stay under a 10 KB shell cap.
- **Edit straight from output.** `c80 callers` and `c80 refs` return verbatim on-disk code windows with exact indentation, auto-extended through closing braces and parens. Agents often patch files without ever opening them.
- **Honest about blind spots.** On Cargo workspaces with optional features, `c80` scans inactive `#[cfg(feature = "...")]` blocks so refactors don't miss gated call sites that `rust-analyzer` isn't compiling.

## Benchmarks

First, 72 controlled short runs (`agy` + `gemini-4-hydrogen-medium`) across four real offline repos (`arrow-rs`, `BadgerDB`, `column-80`, and a 62k-LOC Rust database). Every arm had `ripgrep 15.0.0`, identical stopping rules, and 100% held-out test pass:

| Tool | Tokens vs ripgrep (task med) | Warm time (med / mean) | Disk index |
|---|---:|---:|---:|
| **c80 0.5.0** | **-17%** | 42.0s / 41.1s | **0 MB** |
| gitnexus 1.6.12 | -7% | 43.4s / 40.2s | 49 MB (max 442 MB) |
| ripgrep (baseline) | base | 45.0s / **40.0s** | 0 MB |
| codanna 0.18.0 | +3% | 44.1s / 41.2s | 3 MB (max 16 MB) |
| probe 0.6.0 | +13% | **41.8s** / 43.8s | 0 MB |
| ast-grep 0.51.3 | +21% | 48.9s / 46.6s | 0 MB |

`c80` finished #1 on tokens (`0/36` tool errors), cut file reads by 76%, and was fastest across the 5 multi-file tasks (`36.4s` vs `38.7s` mean). On BadgerDB's colliding `table.Options.BloomFalsePositive` rename, it cut tokens 34% with zero greps while `codanna` errored `NOT_FOUND` and `gitnexus` reported zero impact.

On longer 5 to 9 minute Rust jobs, the savings show up in fresh tokens, dollars, and wall clock:

| Workload | Fresh input / USD | Warm wall time | Peak context |
|---|---:|---:|---:|
| Overnight Rust refactors (`agy`, 2 replays, 1,006 live calls) | **-23% to -28%** fresh | **-21%** | **-9% to -21%** |
| 5,000-line Rust feature PR (`agy`, 2 reps) | **-18%** fresh | **-17%** (-59s) | +4% |
| 5,000-line Rust extraction (`Claude Code` + `Opus 5.5`, cued) | **-15%** billed USD | **-11%** (-41s) | **-13%** |

**What happened on Claude Code:** We ran 156 runs on `Haiku 5.5` and `Opus 5.5`. Unlike `agy`, Claude Code skips `Read` and slices files in `Bash` with `cat`, `sed`, and `grep`. Opus called every competitor zero times across 48 runs, and ignored passive `CLAUDE.md` pointers for `c80` too (`0/6` on tool-neutral backend PRs). When cued in the prompt on the 5,000-line Rust extraction above, it used `c80` cleanly and cut actual billed dollars by 15% and wall time by 11%.

## Why not the alternatives?

- **Pre-indexed code graphs (`GitNexus`, `codanna`):** Go stale the second you edit a file, write up to `442 MB` to disk, guess thousands of call sites by name, and break on Go struct fields. `GitNexus` is also non-commercial.
- **Stateless AST search (`ast-grep`, `probe`):** Instant and always fresh. `ast-grep` is great for bulk rewrites (`--rewrite -U`), just blind to types and imports. Both burned `+14%` to `+17%` more tokens than plain ripgrep.
- **MCP LSP wrappers (`serena`, `cclsp`):** Same compilers underneath, wrong transport. MCP adds tool-schema tax to every turn (`23k` vs `3.5k` tokens on Claude Code) and lacks transitive type shapes and compiler remediation.

## Why not c80?

- **Small or single-file edits:** Plain ripgrep wins. On a single-file Rust edit with unique names and a short greenfield C# PR, an LSP wasn't worth the trip.
- **Cold startup:** First query takes `7-12s` on Rust/C# (`<1s` on Go/TS), paid once per 30-minute daemon window.
- **No bare symbol search yet:** `body`, `callers`, and `refs` expect `<file>::<symbol>`, so unknown file paths still start with one ripgrep call. `c80 find <Symbol>` is next.
- **Read-only:** Pair with `ast-grep --rewrite` when you want bulk edits.
- **Claude Code adoption:** A passive line at the bottom of `CLAUDE.md` won't reliably override Opus's `Bash` habits. Put the rule at the top of `CLAUDE.md` or mention `c80` in your prompt on large jobs.

## Try it

Node >= 22. Install globally, then install the skill and 2-line `AGENTS.md`/`CLAUDE.md` pointer (lifts `agy` adoption from 28% to 100%):

```bash
npm i -g @utilitydelta/c80
c80 skill --install
c80 skill --pointer
```

Rust, Go, TypeScript/JS, Python, and C# (Roslyn). Offline, Apache-2.0, zero telemetry. Full 240+ run methodology and transcripts live in `docs/cli-competitor-research.md` and `docs/cli-benchmark-results.md`.
