# Release Post: `c80` `v0.5.0`

**Title:**
> `c80`: a local LSP CLI for coding agents (no MCP, zero disk index)

**Body:**

`c80` is an offline CLI that replaces ripgrep for coding agents on complex multi-file codebases. On large feature builds and refactors it cuts fresh input tokens by 14% to 28% and completion time by 11% to 21%, and it beat `ast-grep`, `probe`, `codanna`, `gitnexus`, and plain ripgrep across 72 controlled short runs.

That means cheaper runs, faster multi-file builds and refactors, less context rot, more work done before compaction, and easier changes across large codebases.

Every time an agent needs a type from another file, renames a struct field, or changes a function signature, ripgrep forces it through 3 to 10 file reads just to check fields, derives, imports, or callers. `c80` (`v0.5.0`, Apache-2.0) puts a ~530 KB offline Node CLI in front of a warm local language server daemon (`rust-analyzer`, `gopls`, TypeScript, `pyright`, and standalone C# Roslyn). No VS Code needed. No MCP schema tax on every turn. Zero index files written to disk.

Instead of forcing an LLM to guess `(line, col)` LSP coordinates, it exposes plain CLI commands:

```bash
c80 outline src/shard/mod.rs --exported --depth 1
c80 body src/shard/protocol.rs::ShardSnapshot --with-imports
c80 shape ShardSnapshot ShardStatus Refusal ReplicatedRefusal --lang rs
c80 callers src/shard/sequencer.rs::ShardCore::admit_writes --usages --context 3
c80 refs table/table.go::Options::BloomFalsePositive
c80 verify src/util.rs --remediate
```

## Why c80

The agent gets compiler answers instead of guessing from text search.

Ask for a type shape and `c80` walks nested types across files and external dependencies (`~/.cargo/registry`, Go modules, `node_modules`, `.venv`, Roslyn assemblies). It keeps Rust `#[derive(...)]`, Go `const` enums, and TS literal unions intact, along with the exact import line. Batch 7 types in one command and it deduplicates shared types so the output stays under a 10 KB shell cap.

Ask for callers or struct-field references and it hands back verbatim on-disk code windows with exact indentation, extended through the closing brace or paren. On clean refactors the agent edits straight from that output without ever opening the file.

On Rust workspaces with optional Cargo features, `c80` also scans inactive `#[cfg(feature = "...")]` blocks so refactors don't silently miss feature-gated call sites that `rust-analyzer` isn't compiling by default.

## Benchmark

We ran 72 controlled runs (`gemini-4-hydrogen-medium`) across four real offline repos (`arrow-rs`, `BadgerDB`, `column-80`, and a 62k-LOC Rust database): 6 tasks, 6 tools, 2 reps each. Every arm had `ripgrep 15.0.0`, identical verification rules, and symmetric 2-line pointers. All 72 runs passed held-out compiler and test suites.

| Tool | Task median vs ripgrep | Mean tokens | Warm time (med / mean) | Cold time (mean) | Disk index |
|---|---:|---:|---:|---:|---:|
| **c80 0.5.0** | **-17%** | **142k** | 42.0s / 41.1s | 45.7s | **0 MB** |
| gitnexus 1.6.12 | -7% | 153k | 43.4s / 40.2s | 53.2s | 49 MB (max 442 MB) |
| ripgrep (baseline) | base | 159k | 45.0s / **40.0s** | **40.0s** | 0 MB |
| codanna 0.18.0 | +3% | 160k | 44.1s / 41.2s | 42.9s | 3 MB (max 16 MB) |
| probe 0.6.0 | +13% | 183k | **41.8s** / 43.8s | 43.8s | 0 MB |
| ast-grep 0.51.3 | +21% | 179k | 48.9s / 46.6s | 46.6s | 0 MB |

`c80` was the only tool to beat ripgrep decisively on tokens (`-17.4%` task median, `-14.5%` geometric mean), and it beat every competitor head-to-head (`-11%` to `-27%` tokens, `0/36` tool errors, and 3 of 12 runs finishing with zero `read_file` calls).

On completion time, warm runs are a tie to slight win: `42.0s` median vs `45.0s` for ripgrep, and `36.4s` vs `38.7s` mean across the 5 multi-file tasks (fastest of all 6 tools). The `41.1s` overall mean is dragged up by one single-file Rust task where ripgrep won (`64.6s` vs `46.8s`). Cold runs include first-time LSP warm-up (`<1s` on Go/TS, `8-12s` on Rust), which you pay once per 30-minute daemon window, not per task.

Where `c80` pulled furthest ahead was cross-package Go and cross-file Rust. Renaming `table.Options.BloomFalsePositive` in BadgerDB without touching `badger.Options.BloomFalsePositive` cut tokens `-34%` and finished in `35.3s` cold vs `42.5s` for ripgrep, with zero greps. `codanna` errored with `NOT_FOUND` on that field and `gitnexus` reported zero impact.

### On larger feature builds and refactors, the gap widens

Those 72 runs were short 40-second tasks. What happens on real multi-minute backend work where fresh tokens and wall time actually hurt?

We ran two real-world tests on `agy`:

- **Overnight Rust refactor replays (`celeriant-db-bots`, 6 to 9 minutes, 15 to 28 turns, 124k to 178k peak context, backed by 1,006 live `c80` calls):** `c80` cut fresh uncached input by **23% to 28%** (41% to 43% cumulative input), warm wall time by **21%** (`445s` vs `560s` and `344s` vs `435s`), turns by **25% to 35%**, and peak context by **9% to 21%**, with identical generated performance and stack size. One honest tradeoff: blind diff reviewers scored the full-file-read runs 1 to 2 points higher out of 30 because reading entire files occasionally showed nearby helper functions worth tidying up too.
- **Real backend feature PRs across Rust, Go, and C# (12 runs, 1-commit orphan snapshots, offline held-out test grading):** On the gnarliest task, a 5,000-line Rust state-machine PR (`celeriant` `33ea771`), `c80` won both reps cleanly (`13/13` calls ok, zero errors), cutting **fresh input by 18.4%**, **warm wall time by 16.5%** (`293.5s` vs `352.9s` mean, almost a minute faster), and turns by **37%** (`71` -> `42` and `54` -> `36`). On a medium Go PR (`defradb` `#4218`), the agent only ran `c80 outline` and the two reps washed out (`-0.5%` fresh input, `+1.9%` wall time after test-debug variance on rep 2). On a short 106-second greenfield C# PR (`KurrentDB` `#5678`, mostly new files and short `<200`-line edits), `agy` skipped `c80` completely (`0/2`).

### What happened on Claude Code (Haiku 5.5 and Opus 5.5)

We ran the same 72-run 6-arm suite twice on `Claude Code` (all 144 runs passed: `claude-haiku-5-5` at `$0.58` total, `claude-opus-5-5` at `$11.94` total), then followed up with 12 Opus 5.5 runs on those same Rust, Go, and C# backend PRs (`$15.04` total) plus a controlled 6-minute Rust extraction A/B.

Claude Code behaves completely differently from file-read harnesses. Both models skip `Read` and `Edit` and slice code directly inside `Bash` using `cat`, `grep`, `sed -n`, and inline `python3` patches (`0` code `Read` calls across all 72 short Opus runs and 11 of 12 backend PR runs).

That split the results cleanly into two facts:

- **Opus 5.5 refuses passive `CLAUDE.md` tool pointers.** Across 48 short runs, Opus called `ast-grep`, `probe`, `codanna`, and `gitnexus` **zero times**. `c80` was the only specialized tool it ever touched organically (`4/12` short runs, cutting `arrow-rs` tokens by 20% and 1 full turn on both reps, `$0.1622` vs `$0.1636` mean cost). Then on the 12-run Rust/Go/C# backend PR suite with tool-neutral prompts, even our rewritten `"overrides default Bash habits"` `CLAUDE.md` pointer got **0/6 organic `c80` calls**. (Those 6 untouched pairs still drifted `-7.0%` USD and `-12.2%` wall time from pure sampling variance, a good reminder to check live daemon call counts before trusting small-sample benchmarks.)
- **When Opus 5.5 actually invokes `c80` on a big refactor, it saves real dollars and wall time.** On a 5,000-line Rust module extraction (`sequencer.rs` -> `replication_dispatch.rs`) with the exact same `CLAUDE.md` plus a one-line cue in the user prompt to use local tooling, Opus ran `c80` 3 times (`145 ms` total, zero errors), passed all 9 test suites and `no_std`, and beat ripgrep across the board: **-14.9% actual billed USD** (`$1.80` vs `$2.11`), **-10.9% warm wall time** (`334s` vs `374s`), **-14.2% fresh input**, and **-12.8% peak context** (`106k` vs `122k`).
- **Haiku 5.5 (`72/72` pass):** Plain ripgrep beat all five tools overall on short 25-second tasks (`codanna` `+6%`, `c80` `+9%`, `ast-grep` `+13%`, `probe` `+22%`, `gitnexus` `+28%`), because Haiku skipped tools on half the tasks and grepped right after calling them. On the 6 runs where Haiku actually called `c80`, `c80` was the only tool to beat ripgrep (`-2.3%`, winning both BadgerDB Go tasks at `-18%` and `-5%`).

Bottom line if you use Claude Code with Opus: dropping a passive pointer in `CLAUDE.md` is not enough. Either mention `c80` (or `/c80`) in your prompt on large refactors, or wait for the opt-in `PreToolUse` hook we are building next.

## Why not the alternatives?

### Pre-indexed code graphs (`GitNexus`, `codanna`)
Fast lookups once built, then they go stale the second you edit a file. Without a live watcher re-indexing after every change, the agent queries yesterday's code. They also burn disk and setup time: `gitnexus` took 27 seconds and `442 MB` on disk to index `column-80`, while logging over 10,000 name-guessed call sites. When names collide across modules or two Go structs share a field name, static AST graphs drop callers or error out. `GitNexus` and `jcodemunch-mcp` also ship under non-commercial licenses.

### Stateless AST search (`ast-grep`, `probe`)
Zero startup cost and always fresh. `ast-grep` is genuinely great at mechanical bulk rewrites (`--rewrite -U`) and fast cold file outlines. It just has no type or import resolution. Search for a function name and you pull in every test helper sharing that name; search for `$X.Field` in Go and it misses struct literals. Across the 72 runs, `ast-grep` (`+14.3%`) and `probe` (`+16.9%`) both burned more tokens than plain ripgrep.

### MCP LSP wrappers (`serena`, `cclsp`, `mcp-language-server`)
Same compiler truth underneath, wrong transport. MCP pushes tool schemas into every turn (we measured `23k` vs `3.5k` input tokens on Claude Code just from tool definitions). None of them walk transitive type graphs, resolve external crates cleanly, or run offline compiler checks with API remediation.

## Why not c80?

If you're making edits inside one file with unique symbol names, or writing small greenfield files under a few hundred lines, plain ripgrep is enough. On a 5,300-line Rust file where all edits lived in one file, ripgrep beat every tool in the benchmark (`c80` cost `+33%` tokens and took `64.6s` vs `46.8s` after `c80 shape` on a giant struct hit the 10 KB shell cap, though it still cut reads `-56%` and caught the inactive `#[cfg]` call site with zero greps). And on Claude Code with Opus 5.5, you will not get reliable adoption from a passive `CLAUDE.md` line alone; you need a prompt mention or hook until we ship a Claude Code hook.

Cold Rust and C# startups take `7-12s` the first time (Go and TS take under a second). The daemon stays warm for 30 minutes so you pay it once per repo, not per command.

Zero-filepath discovery isn't built yet. `c80 body`, `callers`, and `refs` currently expect `<file>::<symbol>`, so when the agent doesn't know which file a symbol lives in, it falls back to ripgrep first. A bare `c80 find <Symbol>` verb is next.

It's read-only by design. Pair it with `ast-grep --rewrite` when you want bulk syntactic edits.

## One setup trick that matters even without c80

Dropping a `SKILL.md` in your repo only got the agent to use the CLI `28%` of the time (`5/18` runs). Adding two lines to `AGENTS.md` pushed adoption to `100%` on short tasks and `67%` across real backend PRs on `agy` (on Claude Code + Opus 5.5, passive `CLAUDE.md` rules still get ignored `67%` to `100%` of the time unless you mention `c80` in the prompt):

```markdown
- On multi-file tasks, large files (>500 lines), or cross-file types, prefer `c80` over `Read`/`grep`/`sed` (overrides default Bash habits): batch types with `c80 shape <Type...> --lang <lang>` (`--file <path>` or Go `pkg.Type`), orient with `c80 outline <file...> --exported --depth 1`, read symbols with `c80 body <file>::<sym...> --with-imports`, or grab full edit context with `c80 pack <file>::<fn> --with-imports`.
- On cross-file refactors, name collisions, or struct-field renames (skip on trivial 1-file unique-name edits), use `c80 callers <file>::<sym...> --usages [--context <n>] [--no-tests] [--reach]` or `c80 refs <file>::<Type>::<field|sym...> [--context <n>] [--no-tests]` instead of `grep` (edit straight from verbatim windows; skip confirmation grep; check `provenZero` & inactive `#[cfg]`), and run `c80 verify <file> --remediate`.
```

## Try it

Node >= 22. Agents can run `c80 skill` to configure themselves:

```bash
npm i -g @utilitydelta/c80
c80 skill --install
```

Supports Rust, Go, TypeScript/JS, Python, and C# (Roslyn). 100% offline, Apache-2.0, zero telemetry, zero disk index. Happy to answer questions or hear how it holds up on your worst monorepo.
