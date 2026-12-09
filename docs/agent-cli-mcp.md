# Column 80 Internals for CLI Coding Agents

Mainstream CLI coding agents (Claude Code, Codex, AGY) still navigate codebases like it is 1995. They grep for a symbol name, drown in matches across tests and comments, open half a dozen full files, guess an API call, run a raw compiler or test command, parse noisy terminal output, and repeat. That loop burns input tokens, wall-clock seconds, and accuracy on work deterministic local tools already know how to answer.

Column 80 was built explicitly against agent mode ([ARCHITECTURE.md](../ARCHITECTURE.md)). No chat panel, no MCP, no automatic repo indexing. That stays untouched. Yet one layout rule built for headless testing (`src/core/` never imports `vscode`) quietly produced 128 pure TypeScript modules: five headless language server transports, five offline compiler oracles, bounded cross-file type walks, call-graph test discovery, failure compression, and a deterministic code rubric.

This document evaluates extracting those internals into a separate sibling tool (a local daemon with a thin CLI and an optional coarse MCP adapter) to cut token cost, cut latency, and raise accuracy in Claude Code, Codex, and AGY. None of it belongs inside the VS Code extension. The VS-Code-free technical implementation plan lives in [agent-cli-mcp-plan.md](agent-cli-mcp-plan.md), the delivery roadmap in [cli-roadmap.md](cli-roadmap.md), the 109-run falsification benchmark in [cli-benchmark-results.md](cli-benchmark-results.md), and the drop-in agent skill template in [c80-cli/SKILL-template.md](c80-cli/SKILL-template.md). `c80` / `c80d` (`verify`, hardened `shape`, and `callers` across Rust, Go, TypeScript/JS, and Python) is now shipped on `feat/c80-cli`.

## Where grep wins, and where it bleeds

Do not try to replace `rg`. Text search starts cold in milliseconds, needs zero toolchain setup, and handles broken repos where dependencies are missing. Keep grep for string literals, log lines, error text, configs, markdown, SQL, and comments.

Grep falls apart on semantic questions across real Rust, TypeScript, C#, Python, and Go repositories:

- What fields, methods, enum variants, and nested structs belong to this type?
- Where is this symbol actually called (through aliases, re-exports, renamed imports, and typed receivers), and how many direct callers break if its signature changes?
- Which tests reach this function, which ones are destructive, and why did they actually fail?
- Does this edit compile across the real project config, and if it failed on a hallucinated API or missing import, what is the real API on disk?

Why not just wire an existing LSP MCP server (`mcp-language-server`, `cclsp`, Serena, or raw editor LSP wrappers) and call it a day? Three reasons measured directly in this repo.

First, raw LSP demands 0-based line and UTF-16 character coordinates. Models reason in tokens and symbol names, not character offsets, so every off-by-one column guess triggers retries until the agent abandons the tool and sails back to `rg`.

Second, raw LSP responses are either chatty or hostile. Answering one type's shape takes multiple sequential calls, or dumps noise that buries real APIs. Measured live in [surface-injection.md](architecture/surface-injection.md): at a 49-property C# entity, Roslyn returned 69 members, `MEMBER_RESOLVE_CAP` (32) resolved the head alphabetically, and **22 real properties vanished silently**. At `List<Tile>.`, Roslyn served 115 unresolved items with `Where<>` buried at position 113 (`src/core/chainSurface.ts`). In Rust, `macro_rules!` newtypes do not appear in `documentSymbol` at all (`src/core/macroMembers.ts`).

Third, raw tools lie quietly. `tsc -p` exits 0 without ever loading an excluded file. `go build ./...` silently skips non-main library packages under `-o <dir>`. `go test -v` lets `t.Errorf` forge a `--- PASS:` line on stdout. An empty LSP response from a cold server looks identical to "zero callers." A raw wrapper hands those silent lies straight to the agent.

## What `src/core/` already holds

Column 80's moat is not LSP plumbing. It is the synthesis, filtering, and honesty layer built above LSP across five languages, already headless and pinned by frozen contract tests (`test/blind*.test.cjs`).

All five headless LSP transports already live in `src/core/`:

- Rust: `src/core/raLspClient.ts` (`rust-analyzer` stdio; macro-expanded `Type::` completion, enum payload source recovery, workspace trait recovery, 1-hop alias chase, `sortText` blanket-impl filtering).
- TypeScript/JavaScript: `src/core/tsLsExtractor.ts` (in-process TS Language Service loaded from walk-up `node_modules/typescript`; filters untyped-JS loose `any` suggestions).
- C#: `src/core/csLspExtractor.ts` (Roslyn stdio with custom `project/open` ceremony, mandatory incremental `didChange` sync, pre-resolve `object`-member filtering).
- Python: `src/core/pyLspExtractor.ts` (`pyright-langserver --stdio`, `.venv` auto-discovery, dunder filtering, docstring doctest extraction, source-based `Enum` variant detection).
- Go: `src/core/goLspExtractor.ts` (`gopls serve`, postfix and deep-completion filtering).

All five headless compiler oracles live beside them: `compilerOracle.ts` (Rust), `tsOracle.ts`, `csOracle.ts`, `pyOracle.ts`, `goOracle.ts`.

Five compound capabilities built on those seams map straight onto agent cost, accuracy, and speed.

### 1. Bounded cross-file type graphs (`crossFileShape.ts`, `dataShape.ts`, `surfaceRelevance.ts`)

One query resolves a type across files and crates by bounded BFS (`D_MAX`, `B_MAX`, `N_MAX`, plus a render-time character budget), re-anchoring at each field's actual type token inside the parent declaration so shadowing types in inner modules never collide. Private members are stripped (`memberVisibility.ts`), oversized structs truncate cleanly at field boundaries (`... N more fields`), and dropped types are named with the exact bound that cut them (`droppedBy`: `total-types`, `breadth`, `budget`, `member-floor`).

Context order matters as much as content. Measured in `src/core/surfaceRelevance.ts` on a real Rust corpus verified by `cargo test`:

- Failure evidence alone: **0/3** green.
- Evidence + source-ordered receiver surface: **0/3** green.
- Evidence + relevance-ordered surface (same 100 signatures, same budget): **3/3** green.
- Evidence + relevance-ordered, truncated to top 16: **0/3** green.

Reorder without blindly chopping the tail. That single result explains why naive "top-K RAG" fails on code surfaces.

### 2. Callee contracts, usage windows, and epistemic blast radius (`criticizeReach.ts`, `usageWindows.ts`, `criticizeBlast.ts`)

Agents routinely open five files just to check whether a helper can fail or how a method gets called. `criticizeReach.ts` resolves every external/workspace callee in a function into a compact table of `name`, `where`, `signature`, and `doc`. It exists because a blind head-to-head review test (`criticizeReach.ts`) showed models inventing failure modes for calls whose signatures prove they cannot fail (demanding `Result` around `format!`).

`usageWindows.ts` turns semantic `references()` hits into deduped, dedented, self-excluded call windows within an exact character budget, dropping a window whole rather than cutting a call in half. `criticizeBlast.ts` counts direct callers at depth 1 and returns `undefined` (never `0`) if any request failed, hit `N_MAX = 500`, or turned away out-of-scope callers. Aye, an agent told "0 callers" from a truncated walk will happily smash a public signature and sink the build; an explicit refusal stops that cold.

### 3. Surgical covering tests, safety exclusions, and 78x failure compression (`callWalk.ts`, `testDiscovery.ts`, `testExclusion.ts`, `tddLang.ts`, `failureDigest.ts`)

Running a full suite after a one-function edit wastes minutes; guessing `cargo test foo` misses indirect callers or silently runs zero tests and exits 0.

- **Request-capped upward BFS (`callWalk.ts`, `coveringTestRun.ts`)**: Bounds by request count (`R_MAX = 150`), admitted nodes (`N_MAX = 600`), and depth (`D_MAX = 8`), never wall clock. A wall-clock timeout turned server cache warmth into different answers for identical code (250ms found 0 tests, 2000ms found 303 tests on the same function). Graded on a 534-test crate: 100% precision at distance <= 2, ~89% deeper, **zero executing tests missed at depth 8**.
- **Destructive-test exclusion (`testExclusion.ts`)**: Filters dangerous fixtures before execution. On a real C# repo, **45 of 257 tests** sat in `[Collection("postgres")]` running `DROP TABLE ... CASCADE` and `Directory.Delete(recursive: true)`. Letting an autonomous loop fire those on every edit is asking for a wiped local database.
- **Non-forgeable parsing and 3-way no-run honesty (`tddLang.ts`)**: Reads structured outputs (`go test -json`, pytest `--junit-xml`, vitest `--reporter=json`, dotnet TRX, Rust libtest) and separates `buildError`, `environmentError`, and `filterMatchedNothing`.
- **Failure digestion (`failureDigest.ts`)**: Measured on 40 real Rust failures from a seeded bug. Raw runner output took **4,682 tokens** (24,358 with test bodies). Deduplicated failure shapes plus product locations took **60 tokens**, stripping repeated `RUST_BACKTRACE` noise and grouping identical failures cleanly.

### 4. Earned-green compiler verify plus same-turn remediation (`compilerOracle.ts`, `compilerDirected.ts`, `catalog.ts`, `cfgScan.ts`, `tightenRatify.ts`, `rustReach.ts`)

Each oracle refuses unearned greens and pins offline execution:

- Rust: `cargo check --all-targets --keep-going --message-format=json` (sees `#[cfg(test)]` and refuses to hide test errors behind one broken example).
- TypeScript: project-local walk-up `node_modules/typescript` plus a `--listFilesOnly` coverage probe so excluded files never pass as green.
- C#: project-scoped `dotnet build --no-restore` with SARIF v2.1.0 ErrorLog (0.4-0.9s warm on a 12-project solution) and `dotnet msbuild -getItem` coverage probe.
- Python: `pyright --outputjson` with project `.venv` resolution and a compile-time-enforced `BaselineCheck` storm gate.
- Go: `go test -c -o /dev/null ./...` pinned with `GOPROXY=off GOWORK=off GOENV=off`.

When a check fails, `compilerDirected.ts` turns the diagnostic into the exact missing ground truth in the same response:

- Hallucinated method or builder chain: inject a worked local example from `~/.cargo/registry/src/` OR member signatures, never both.
- Uninstalled crate: inject the direct-dependency catalog (`catalog.ts` over `cargo metadata`), triggered only on error.
- Feature-gated Rust module (e.g. `object_store::aws`): `cfgScan.ts` + `crateResolution.ts` reads local `lib.rs` `#[cfg(feature = "...")]` gates and resolves internal tokens to the public Cargo feature name.
- Missing import: deterministic `qualifyImport` or `importLineFor` (`tightenRatify.ts` + `rustReach.ts`, chasing `pub use` re-exports to avoid E0603). Graded compile precision across five languages ([tighten-doc-comment.md](architecture/tighten-doc-comment.md)): Rust **100.0%** (109/109), Go **99.9%** (1,517/1,518), Python **100.0%** (209/209), C# **100.0%** (519/519), TypeScript **100.0%** (588/588).

### 5. Deterministic rubric plus honesty caveats (`criticize*.ts`)

Asking an LLM to review the same unchanged function three times at `temperature: 0` scored **0/3** identical finding sets on `qwen3-coder:30b` and **0/3** on a frontier cloud model at 34s per press ([criticize.md](architecture/criticize.md)). Column 80 replaced free-form model judgment with a fixed 14-dimension rubric across five languages, where 13 of 14 shipping dimensions scored **100% precision** on the 138-row labelled set (`pass-through` at 85.7%) and recall is the weak half (`cqs` 28.6%, `world` 60%, `unadmitted-failure` 64.3%), so a clean card is never a certificate.

One load-bearing caveat visible in `src/core/criticizeHonesty.ts`: the four honesty dimensions (`clock`, `prng`, `env`, `world`) were later moved to a model judge (`criticizeHonestyModel.ts`) and unconditionally return `blind` when run zero-LLM. Running `scoreFunction` standalone without a model therefore scores 10 static dimensions (9 elevated; 8 on TypeScript) rather than all 14. That makes it a weaker standalone v1 CLI command than type shapes, caller blast radius, verified compiles, and covering tests.

## Negative results worth carrying over

Half the value in Column 80's logs is what lost its arm in measurement. Any agent harness reusing this code should keep these scars visible so nobody rebuilds the same traps:

- **Blanket dependency allowlists backfire**: telling a model "use only these installed crates" dropped std-correct tasks from **8/8 to 0/8** ([surface-injection.md](architecture/surface-injection.md)). Inject `catalog.ts` only after an unresolved-crate diagnostic.
- **Signatures stacked onto examples hurt**: enumerated signatures scored **0/10** alone on the `fastbloom` builder chain and actively degraded output when piled onto a working example. Pick one shape from the diagnostic.
- **Unfiltered usage windows lose**: wiring `usageWindows` into repair rounds cost 6 passes (36/48 down to 30/48) and added 2.6s median latency because **51% of windows landed outside the workspace** ([compiler-oracle.md](architecture/compiler-oracle.md)). That is why `repairUsageWindows` defaults off.
- **Downward surfaces cannot fix caller-direction invariants**: [dumb-models-work.md](dumb-models-work.md) proved a 30B local model matches frontier quality on implementation from a clear spec, but a downward type surface (~depth 2, 600-token budget) can never see performance or ordering invariants sitting two crates upstream.

## Architecture options: CLI vs. MCP vs. Daemon

Cold-start latency rules out naive designs before a line of code is written. Measured live in [surface-injection.md](architecture/surface-injection.md) and [tighten-doc-comment.md](architecture/tighten-doc-comment.md):

| Language server | Cold readiness | Warm `workspace/symbol` p50 | Warm `references` |
|---|---|---|---|
| `rust-analyzer` | 32s (`whenReady` on `acme-db`; 4.9s before warm in host) | 1.2ms (116.1ms first query) | ~1ms unchanged; 86ms p50 / 3.8s p95 post-edit |
| Roslyn (C#) | 6.7-12s (plus unstable `references` until full solution load) | 0.4ms | ~503ms fixed streaming floor |
| `gopls` | fast (module-scoped) | 3.8ms | module-scoped |
| `tsserver` / TS LS | 2.0s before warm | 13.9ms (`navto`) | program-scoped |
| `pyright` | 2.1s before warm | requires one opened file first | ~600ms first, ~1ms after |

Three shapes exist.

1. **Stateless one-shot CLI (spawn LSP per command).** Dead in the water. Paying 32s for `rust-analyzer` or 12s for Roslyn on every lookup makes grep look instantaneous by comparison.
2. **Pure MCP server exposing atomic LSP verbs (`hover`, `definition`, `references`, `completions`).** Keeps LSPs warm, but pays both the coordinate tax and the per-turn tool-schema tax. Remember Column 80's own measurement in [ARCHITECTURE.md](../ARCHITECTURE.md): passing `--tools ""` to `claude 2.1.224` dropped input context on the same prompt from **23,217 tokens to 3,471 tokens**. Tool schemas are not free. Every non-lazy MCP tool you pile on charges rent on every turn, and Codex CLI still works most naturally through shell commands.
3. **One persistent per-workspace daemon (`c80d`) + thin CLI primary (`c80`) + optional 4-to-5 coarse-tool MCP adapter (`c80 mcp`).** **Recommended.**

Why Option 3 wins:

- `c80d` auto-spawns on first use over a workspace-keyed Unix socket, keeps LSPs and metadata caches warm, watches on-disk file changes, and idle-reaps after inactivity.
- The `c80` CLI carries near-zero per-turn prompt tax (a short `SKILL.md` or `AGENTS.md` snippet covers usage), composes with pipes and `--json`, and works identically across Claude Code, Codex, AGY, `run_workflow` scripts, git hooks, and CI.
- `c80 mcp` rides the exact same daemon for sandboxed setups where Bash needs per-call approval but read-only MCP tools auto-approve. Expose only four coarse, task-level tools (`inspect_type`, `inspect_callers`, `covering_tests`, `verify_and_diagnose`).
- **Symbol-name-first addressing everywhere.** The agent passes `Order` or `src/billing.rs::compute_total`, resolved via `resolveTypeCursorByName`, `documentSymbol`, and text-quoted anchors (`criticizeAdvise.ts`). Never make an LLM count UTF-16 columns.

## Real gaps to close before shipping

Extraction is cheap, not free. Six concrete engineering gaps sit between today's `src/core/` and a working `c80d` (detailed step-by-step in [agent-cli-mcp-plan.md](agent-cli-mcp-plan.md)):

1. **Headless call hierarchy.** `callWalk.ts`, `testDiscovery.ts`, and `criticizeBlast.ts` are pure, but `prepareCallHierarchy` and `incomingCalls` currently live only in `src/vscode/callHierarchy.ts`. Wire them into the stdio transports plus `TsLsExtractor` (for callers/blast radius), while keeping the honest TypeScript refusal for test-level discovery (`coveringTestRun.ts`).
2. **Transport concurrency, caching, and project-root fixes.** `CsOracle` writes SARIF to a deterministic `/tmp` path with no lock; `compilerOracle.ts` keeps private un-invalidatable coverage Maps; `TsLsExtractor` ignores solution-style `tsconfig.json` `references` and runs synchronously on the main event loop; `PyLspExtractor.ready()` stalls up to 9s on `.pyi` stubs; and monorepos require keying extractors by `(languageProjectRoot, languageId)` separately from the repo socket root.
3. **On-disk file synchronization.** Headless transports assume explicit `openDocument`/`applyEdit` overlays (and `CsLspExtractor`/`PyLspExtractor` lazily `didOpen` files internally). `c80d` must track opened URIs, watch source directories safely (skipping `node_modules`/`target`/`.venv`/`.git/objects`), re-stat on `.git/HEAD` or `.git/index` changes, and push `didChange`/`didClose`/`didChangeWatchedFiles` under an RW-lock.
4. **Duplicate LSP memory when VS Code is open.** Spawning a rival `rust-analyzer` or Roslyn next to an open editor doubles memory and cold-indexing cost. See Crossover 1 below.
5. **Roslyn settling vs. `provenZero`.** `workspace/projectInitializationComplete` does not guarantee stable `references`/`callHierarchy` on Roslyn ([surface-injection.md](architecture/surface-injection.md)), so C# must never emit `provenZero: true` without positive settling confirmation.
6. **Language ceilings stay ceilings.** Pylance refuses to run outside VS Code (license exit 1), so headless Python stays on `pyright-langserver`; Python untyped `Any` darkness (11-52%) and Roslyn's 500ms reference floor do not go away. Preserve Column 80's explicit refusal fields (`droppedBy`, `provenZero`, dark-site markers) in CLI/MCP output so agents never mistake silence for truth.

## High-leverage crossovers

Once `c80d` exists, several unexpected workflows fall out of code Column 80 already owns.

### 1. VS Code warm-LSP loopback bridge and shared live context blocks

Add an opt-in, strictly read-only loopback socket to the Column 80 extension. When `c80` spots a live VS Code window for the same workspace, it proxies through the editor's already-warm language servers: zero duplicate RAM, instant warm queries, unsaved-buffer visibility, and Pylance access.

Pair that with `c80 context` reading `ContextBlockStore` (`contextBlocks.ts`). The human pins live line ranges in VS Code's Model Context panel; Claude Code, Codex, or AGY reads those exact live ranges instead of guessing which files to stow in context.

### 2. `PostToolUse` / stop verification hooks

Wire `c80 verify --file <path>` as a Claude Code `PostToolUse` hook (or Codex/AGY post-edit step). A broken edit immediately hands back structured diagnostics, deterministic `qualifyImport` edits, and compiler-directed remediation (worked example, member signatures, Cargo feature gate, or installed-crate catalog) in the same turn. Follow green compiles with `c80 tests --for <file::fn>` for safe covering-test runs and a 60-token `failureDigest`.

### 3. Reverse delegation: Frontier Architect, Local GPU Hands

Flip `claudeCodeInstruct.ts` around. Grounded in [dumb-models-work.md](dumb-models-work.md) and [hardware-tiers.md](architecture/hardware-tiers.md), let a frontier CLI agent handle architecture, caller-direction invariants, signatures, doc comments, and `// step` body sketches (`scaffold.ts`), then invoke `c80 implement <file::fn>` to delegate leaf bodies to the local Ollama 30B behind Column 80's surface injection, punt mitigation (`punt.ts`), 2-round compiler repair, and `span.ts` boundary fence. Keep frontier quota for design work; spend local GPU cycles on mechanical translation.

### 4. Human-in-the-loop blank-value TDD specs

Agents writing code and tests together routinely manufacture false greens. [dumb-models-work.md](dumb-models-work.md) recorded a model writing a 406-byte fixture for a 4 MiB cap; [ideas.md](ideas.md) names the underlying Goodhart fork (never let a model optimize the oracle that judges it). Exposing `tddLang.ts`, `tddTable.ts`, and `tabstop.ts` lets an agent emit parameterized test tables with blank expected-value holes for the human to fill before the agent touches the implementation.

### 5. CI truth layer and evidence packs for AI PR reviewers

- Zero-LLM CI gate (`c80 critique --diff main..HEAD`, deferred past v1): the 10 deterministic rubric dimensions plus direct caller blast radius across five languages (with the 4 honesty dimensions added only when a model leg runs).
- Grounding pack for AI reviewers (Claude `/review`, Codex review, PR bots): hand the reviewer `criticizeReach` (resolved callee signatures and docs), `criticizeBlast` (direct caller count), and `discoverCoveringTests` (`provenZero` flagging changed functions with zero covering tests in the crate or module). Cuts invented failure modes directly.

### 6. Offline codebase-grounded voice dictation for terminal agents

Column 80 already ships `column80-capture` (miniaudio), resident `whisper-server` (~250ms warm decode on a 6s take), 0.9MB Silero VAD, OS speaker mute (`speakerMute.ts`), and `spokenName.ts` + `tightenRatify.ts` ([dictation.md](architecture/dictation.md)). Wrapping that as `c80 dictate` (stdout, clipboard, or tmux) lets a developer talk to Claude Code, Codex, or AGY offline while spoken identifiers ("shard mem cache") resolve against the workspace symbol index and land backticked in exact casing.

### 7. Doc-comment and architecture-doc drift linting

`tightenRatify.ts` (workspace symbol existence plus import reachability) and `tightenFlags.ts` (restatement detection plus the undefined-term flag calibrated to **0.7%** across 17,774 doc blocks) can run as `c80 docs check` after refactors to catch phantom backticked identifiers and signature-restating fluff.

### 8. Surgical edit scope fences

Agents love "helpful" cleanups outside the requested function and quietly erase human comments. Wrapping edits with `span.ts` (byte-compare-outside-span oracle) and `scaffoldKeep.ts` (body-depth comment preservation) turns function scope into a hard check rather than a polite prompt suggestion.

## Falsify before building

Do not spin up standalone Roslyn setup, an MCP server, or a VS Code bridge on faith. Run a controlled falsification spike first over **Rust, Go, and TypeScript**, matching the repo's own discipline:

1. Wire `c80d` + `c80` over existing `src/core/` transports with four commands: `shape`, `callers` (blast + workspace-only usage windows + opt-in `--reach`), `verify` (oracle + per-file grouped remediation), and `tests` (covering-test walk + `failureDigest`).
2. Sample a frozen, stratified task set from real git history (single-file bugfix, cross-file feature, signature refactor) and run >= 3 repetitions in Claude Code, Codex, and AGY across three arms:
   - Control A: standard `rg`, file reads, and raw shell compiler/test commands.
   - Control B: raw LSP baseline (e.g. `cclsp` or built-in LSP on at least Rust) to separate "any LSP beats grep" from Column 80's synthesis layer.
   - Treatment C: `c80` introduced via a short `SKILL.md`.
3. Reset git HEAD and pre-warm identical build caches before every arm. Grade against independent held-out tests, never agent-written tests. Measure cold and warm wall-clock times separately, uncached/cached/output tokens separately, tool-call turns, compile/test retry rounds, and redundant double-reads.

If Arm C does not cut turns, retries, and uncached tokens cleanly against both baselines, scuttle the ship and move on. Build standalone C# Roslyn support, the thin 4-tool MCP adapter, and the VS Code loopback bridge only after the CLI arm earns its keep.
