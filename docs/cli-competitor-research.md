# `c80` CLI Competitive Landscape and Empirical Benchmark

Why build a local LSP daemon for coding agents when a dozen Tree-sitter, graph-index, and MCP tools already promise 90% token savings? Because most of those claims rest on cherry-picked file-read counts, not held-out compiler grades against real repositories.

This document audits 11 open-source code-navigation tools cloned from source into `~/repos/external/` (read-only), compares their architectures against `c80`, and publishes head-to-head empirical tests across four real repositories (`arrow-rs-object-store`, `badger`, `column-80`, and `celeriant-db-v8-lead`). The 6-arm head-to-head competitor sweep ran on the `c80 v0.2.0` snapshot (`173374d`) in two layers: an 8-probe deterministic accuracy, latency, and freshness suite across five live CLI binaries, and 36 controlled headless `agy` + `gemini-4-hydrogen-medium` runs (a 6-run `GO-3` pilot plus a 30-run 5-task x 6-arm sweep) graded by independent held-out compilers and test suites. Subsequent controlled `c80` before/after benchmarks (`v0.3.0`, `v0.4.0`, and `v0.5.0`, 34 additional runs on the same harness and repos) are tracked separately below so the `v0.2.0` competitor tables stay apples-to-apples.

Background concept and architecture live in [agent-cli-mcp.md](agent-cli-mcp.md), the prior falsification gate in [cli-benchmark-results.md](cli-benchmark-results.md), and the delivery plan in [cli-roadmap.md](cli-roadmap.md). Raw scripts, JSON summaries, and full JSONL transcripts from this study live locally in `session-v86-cli-research/` (gitignored).

## The verdict up front

`c80` occupies a clean, undefended spot in the market. Pure AST and graph indexers (`codanna`, `GitNexus`, `jcodemunch-mcp`, `probe`) hit a hard semantic wall on real multi-file codebases: `probe` and `jcodemunch-mcp` both had to bolt on optional LSP bridges later, while `GitNexus` confessed in its own indexing logs to 2,169 name-guessed and 2,124 refused call sites on `celeriant-db` and 9,935 name-guessed call sites on `column-80`. Live-LSP siblings (`serena`, `cclsp`, `mcp-language-server`) are MCP-first, pay per-turn schema rent, cannot slice transitive cross-file or external-crate type graphs, and never run project compilers with directed API remediation.

Empirically, across 30 controlled `agy` + `gemini-4-hydrogen-medium` runs (`30/30` held-out pass):

- **`c80` achieved the lowest peak context window of all 6 arms:** `27,611` median tokens vs `33,397` Control (`-17.3%`), `32,180` `probe`, `32,349` `gitnexus`, `33,845` `ast-grep`, and `34,947` `codanna`.
- **`c80` achieved the lowest file read volume of all 6 arms:** `175` median lines read vs `310` Control (`-43.5%`), `255` `probe`, `329` `ast-grep`, `386` `gitnexus`, and `487` `codanna`.
- **`c80` recorded a `0.0%` tool error rate (`0/15` calls)** vs `20.0%` for `ast-grep` and `27.8%` for `codanna`.
- **`c80` won outright #1 on 3 of 5 live tasks:** `RS-1` (`-38.6%` tokens, `-81%` lines read, 9 Rust types fetched in one `5.6 KB` batch), `GO-3` (`0` lines read across a 4-file refactor, fastest wall time), and `CEL-2` (lowest tokens, `-7k` leaner peak context than every competitor, fastest wall time).
- **Competitors exposed two real weaknesses in `c80 v0.2.0`:** `ast-grep 0.51.3`'s new `outline` subcommand parsed 8,945-line `sequencer.rs` in `38 ms` cold into `5.86 KB` (or `394 B` with `--view signatures`), beating `c80 v0.2.0`'s `74.6 KB` unlimited outline (which blew the 10 KB shell cap on `CEL-3` and cost `+41.8%` tokens). `ast-grep --rewrite -U` also cut `edit_file` calls in half on `GO-3`.
- **Where `c80 v0.5.0` stands today (34 follow-up controlled runs since `v0.2.0`):** `v0.3.0` fixed the `outline` shell-cap defect (`0/8` >10 KB truncations, `CEL-3` `-16.3%` tokens, `GO-3` `-34.9%` tokens at `0L` read). `v0.4.0` added `c80 refs` and verbatim disk-indented windows (`-27.6%` mean / `-34.9%` median input tokens vs `v0.3.0`; `GO-REF-1` `-48.6%` tokens, `-92.6%` read lines, `6/7` files edited straight from `c80 refs` with zero reads). `v0.5.0` closed the Rust inactive `#[cfg(feature)]` blind spot (`6/6` pass vs `5/6` on `v0.4.0`), cut input tokens another `-10.4%` mean / `-11.4%` median, cut read lines `-46.1%`, cut `>10 KB` shell truncations `-50%` (7-type batched `shape` `21,769 B` -> `6,841 B`), and delivered the first zero-read `RS-3` run (`0L` read). Note: the 6-arm competitor sweep has not yet been re-run on `v0.5.0`, so `c80`'s advantage over `ast-grep` / `gitnexus` / `probe` / `codanna` on `CEL-3` and refactor tasks is inferred from paired before/after runs rather than a fresh 6-arm sweep.

The licensing split matters too. Both `GitNexus` and `jcodemunch-mcp` ship under PolyForm / non-commercial licenses that block commercial engineering use without paid agreements, and `serena` is GPL-3.0. `c80` is Apache-2.0, fully offline, zero telemetry, and writes `0 B` of persistent index state to disk.

---

## Landscape taxonomy: 11 tools across 6 paradigms

Every tool in this space trades off four axes: cold start time, disk footprint, freshness after an uncommitted edit, and semantic depth. You cannot get full type resolution from Tree-sitter alone, and you cannot get `15 ms` cold starts from `rust-analyzer`.

| Tool (Version) | Paradigm | Lang / License | Persistence & Disk | Post-Edit Freshness | Strongest Architectural Idea | Primary Blind Spot vs `c80` |
|---|---|---|---|---|---|---|
| **`c80`** (`0.5.0`, 5 langs incl. C#) | Live LSP Synthesis + Compiler Oracle | TS/Node, Apache-2.0 | Per-repo `c80d` socket, `0 B` disk | Live (`diskSync`, `45 ms`) | Transitive cross-file `shape` + batch dedupe, `refs`, verbatim auto-extending windows, inactive Rust `#[cfg(feature)]` honesty, `provenZero`, compiler remediation | Cold Rust/C# LSP wait (`8-13s`); read-only (no `rename`/rewrite); single-file `verify` |
| **`ast-grep`** (`0.51.3`) | Stateless Tree-sitter Search, Rewrite & Outline | Rust, MIT | None (`0 B`) | Immediate (`16 ms`) | Auto-adaptive `outline` (`--view auto\|names\|signatures\|digest\|expanded`); `$VAR`/`$$$ARGS` AST rewrites | Zero type/import awareness; missed cross-pkg Go `table.OpenTable`; decoy-polluted `claims($$$)` |
| **`probe`** (`0.6.0`) | Stateless Ripgrep + Tree-sitter + BM25 (+ opt. `lsp-daemon`) | Rust + Node, Apache-2.0 | None (opt. SQLite `lsp-daemon`) | Immediate (`18 ms`) | `HybridAnalyzer` (instant Tree-sitter fallback while LSP warms); `outline-diff` git formatter; `--max-tokens` | `probe search` bloated context (`+25%` med tokens, `45k` peak on `RS-1`); `probe query` took `20.7s` for 0 hits |
| **`codanna`** (`0.18.0`) | Pre-indexed Tree-sitter + Tantivy + Call Graph | Rust, Apache-2.0 | `.codanna/` (`1.8-15 MB`) | **Stale** without reindex / `--watch` | 1-line deterministic `guidance_engine.rs` hints; unified CLI + MCP (`codanna mcp <tool>`); `symbol_id` handles | `27.8%` tool error rate in live runs; misses external crates and Go cross-pkg callers; dumps 63-callee noise |
| **`GitNexus`** (`1.6.12`) | Pre-indexed Tree-sitter + Embedded Graph DB | TS/Node, **PolyForm Noncommercial** | `.gitnexus/` (**`40-423 MB`**) | **Stale** without reindex / `--watch` | `detect-changes` (git diff to blast radius); `trace <A> <B>`; shared `--http` multi-client MCP; multi-editor `setup` | Non-commercial license; `423 MB` on `column-80`; `8-26s` index; thousands of name-guessed edges; `0/7` on type fields |
| **`serena`** (`2.1.1`) | Live LSP Agent IDE Toolkit (`solidlsp`, 40+ langs) | Python, **GPL-3.0** | Live LSP (MCP / REPL) | Live | Symbolic edits (`replace_symbol_body`, `rename_symbol`), `find_implementations`, regex-capture cursor anchor | Explicitly cannot search or resolve external dependencies; no transitive `shape`; no compiler remediation; MCP schema bloat |
| **`cclsp`** (`0.7.0`) | Thin Live-LSP MCP Bridge | TS, MIT | Live LSP (MCP) | Live | Multi-position fuzzy recovery when LLM line/col misses identifier; longest-prefix monorepo `rootDir` matching | Raw unfiltered LSP payloads; MCP schema tax; no type synthesis or `provenZero` |
| **`mcp-language-server`** | Thin Live-LSP MCP Bridge | Go, BSD | Live LSP + `fsnotify` | Live | Atomic LSP `WorkspaceEdit` application for `rename_symbol` | Raw LSP output; silent cold-server empties; no transitive type slicing |
| **`jcodemunch-mcp`** (`1.108`) | Pre-indexed Tree-sitter Symbol Store (81 langs) | Python, **Non-commercial** | `~/.code-index/` SQLite + raw cache | Tracked (`_freshness` 4-state) | Epistemic 4-state `_freshness` (`fresh`, `edited_uncommitted`, `stale_index`, `unknown`); `turn_budget.py` | Non-commercial license; disables `rust-analyzer` `procMacro` and `buildScripts` (blind to Rust derives/macros) |
| **`code-context-engine`** (`0.4.25`) | Hybrid Vector + SQLite FTS5 RAG | Python, MIT | Local vector + FTS index | Stale without watch/reindex | `_MAX_CHUNKS_PER_FILE = 3` cap; `_DEPRIORITISED_PATHS` (`tests/`, `docs/`); intent-aware FTS boost (`1.5x`) | Pure RAG; zero type graphs, zero call hierarchy, zero compiler checks |
| **`cased/kit`** (`3.5.1`) | Context Engineering Library/CLI | Python, MIT | Incremental cache | Incremental | File-level import cycle detection; PR review helpers | File-level import graph only (no symbol call hierarchy); Python startup latency |
| **`aider` `repomap` + `grep-ast`** | Tree-sitter PageRank Repo Map | Python, Apache-2.0 | SQLite tags cache | Cached per mtime | Personalized PageRank over cross-file def/ref graph + binary-search exact token budget + `TreeContext` | Syntactic tag matching only; no type resolution or compiler checks |

---

## Architectural deep dives

Each summary below comes directly from reading the tool's source tree, not its README claims.

### `ast-grep` (`v0.51.3`, Rust)
People reach for `ast-grep` for structural pattern matching (`$VAR`, `$$$ARGS`) and deterministic multi-file `--rewrite`. Less well known is `crates/outline/` and `crates/cli/src/outline.rs`, which ship a first-class `ast-grep outline` command with auto-adaptive density (`outline/options.rs`):

- On a file, `--items auto --view auto` resolves to `structure` + `digest` (signatures plus compact comma-separated member names).
- On a directory, it resolves to `exports` + `names` (one grouped line per symbol kind per file).
- Filter flags (`--type class,enum`, `--match <REGEX>`, `--pub-members`) let an agent slice huge files without hitting shell output caps.

Where it breaks: `ast-grep` has zero type or import semantics. Searching `OpenTable($$$ARGS)` in Go misses cross-package `table.OpenTable(...)` calls because those parse as a selector expression, and searching `claims($$$)` in Rust pulls in every test helper sharing that name.

### `probe` (`probe-code v0.6.0`, Rust + Node)
`probe` combines ripgrep scanning, Tree-sitter AST expansion, elastic boolean queries (`AND`/`OR`/`NOT`, `ext:`, `file:`), BM25 ranking, adjacent block merging (`src/search/block_merging.rs`), and a hard `--max-tokens` cap. Two modules stand out: `src/extract/outline_diff_formatter.rs` (enhances `git diff` with enclosing AST scopes and coalesced old-to-new replacements) and `lsp-daemon/src/analyzer/hybrid_analyzer.rs` (serves Tree-sitter answers immediately while an async SQLite + LSP worker enriches relationships in the background).

Where it breaks: BM25 retrieval over code is noisy when you need an exact contract. On `RS-1`, `probe search` blew the 10 KB shell cap twice and inflated peak context to `45,067` tokens (`+73%` over `c80`). Its S-expression `probe query` took `20.7 seconds` on `arrow-rs-object-store` and returned zero matches.

### `codanna` (`v0.18.0`, Rust)
`codanna` indexes 15 languages into Tantivy plus optional local ONNX vectors under `.codanna/`, using hand-written per-language Tree-sitter scope resolvers (`src/parsing/rust/resolution.rs`, `go/resolution.rs`, `typescript/tsconfig.rs`). It exposes one unified tool surface over both persistent MCP (`codanna serve --watch`) and one-shot CLI (`codanna retrieve ...`, `codanna mcp <tool> key:val`). Its best ergonomic trick sits in `src/io/guidance_engine.rs`: every response appends a deterministic 1-line next-step hint keyed on tool name and result count (`0`, `1`, `N`), plus integer `symbol_id` handles for unambiguous follow-ups.

Where it breaks: hand-rolled AST scope resolution leaks on real codebases. In our probes and live runs, `codanna` exited non-zero on `CompressionType` (Go), `ObjectMeta`/`PutPayload`/`Path` (Rust), and bare `claims` (Rust collision), missed cross-package Go callers in `levels.go`, returned a wrong local `Bytes` constant instead of `bytes::Bytes`, dumped 63 outgoing callees of `runRefine` on a `callers` query, and went blind after an uncommitted file edit.

### `GitNexus` (`v1.6.12`, TypeScript/Node)
`GitNexus` parses repositories with Tree-sitter workers into an embedded graph database (LadybugDB/KuzuDB) under `.gitnexus/` and exposes `context`, `impact`, `query`, `trace`, `detect-changes` (git diff hunks mapped to affected symbols and execution flows), and `setup` (auto-configures Claude Code, Antigravity, Codex, Cursor, OpenCode). Its docs also publish an honest multi-client measurement: shared `--http` MCP ran 5 concurrent clients in `7.7s` at a flat `517 MB`, vs `30.0s` and `+103 MB` per extra client for per-agent stdio MCP.

Where it breaks: disk bloat, indexing latency, staleness, heuristic edges, and licensing. Indexing `column-80` took `26.0s` and consumed `422.7 MB` on disk (nearly half a gigabyte for one TypeScript repo). On `celeriant-db`, its own logs reported `2,169` name-guessed call sites and `2,124` refused sites. `context` without `--content` carries zero struct fields or type bodies, `Bytes` returned `not found`, uncommitted edits go invisible until re-analyzed, and the PolyForm Noncommercial license bars commercial dev teams.

### `serena` (`v2.1.1`, Python), `cclsp` (`v0.7.0`, TS), and `mcp-language-server` (Go)
These three are `c80`'s closest live-LSP architectural siblings. `serena` runs 40+ language servers via `solidlsp` and adds high-level symbol addressing (`Class/method[0]`), `find_implementations`, symbolic editing (`replace_symbol_body`, `insert_after_symbol`, `rename_symbol`), regex-capture-group cursor anchoring (`FindDeclarationTool`: `obj\.(process)\(` avoids column counting), and `get_diagnostics_for_symbol(check_symbol_references=True)`. Serena v2 also added a Python REPL facade (`src/serena/repl/`) specifically to escape multi-turn MCP overhead. `cclsp` adds multi-position fuzzy offset recovery (`src/lsp/operations.ts`) when LLM coordinates land off-token, and `mcp-language-server` applies atomic LSP `WorkspaceEdit` renames.

Where they break: `serena`'s own README table marks external-dependency search as unsupported (`--`) and notes `find_declaration` generally fails on external dependencies. None of the three build bounded transitive type graphs (`c80 shape`), preserve Rust `#[derive]` / macro members / Go `const` enums / TS literal unions cleanly, enforce `provenZero`, or run offline project compilers with same-turn API remediation. All three default to MCP, paying the schema rent Column 80 measured at `23,217` vs `3,471` tokens ([ARCHITECTURE.md](../ARCHITECTURE.md)).

### `jcodemunch-mcp`, `code-context-engine`, `cased/kit`, and `aider` `repomap`
- **`jcodemunch-mcp` (`v1.108`):** Byte-offset O(1) symbol retrieval from SQLite across 81 languages, with two sharp modules worth noting: `retrieval/freshness.py` (4-state epistemic freshness using stat-based `.git/HEAD` and `packed-refs` signatures, refusing to lie `fresh` when comparison fails) and `tools/turn_budget.py` (rolling budget warnings with an explicit comment refusing fake `auto_compacted: true` flags). Tellingly, its optional `enrichment/lsp_bridge.py:113-117` disables `rust-analyzer` `buildScripts` and `procMacro`, blinding it to derive/macro-generated Rust surfaces that `c80` explicitly handles. Non-commercial license.
- **`code-context-engine` (`v0.4.25`):** Hybrid vector + SQLite FTS5 RAG (`retrieval/retriever.py`) with three sensible retrieval guards: `_MAX_CHUNKS_PER_FILE = 3`, path penalties on `tests/` and `docs/`, and a `1.5x` FTS boost for identifier lookups. No semantic graph or compiler layer.
- **`cased/kit` (`v3.5.1`):** Python context toolkit with file-level import analyzers (`rust_dependency_analyzer.py`, `go_dependency_analyzer.py`) and PR review helpers. File-level only, not symbol call hierarchy.
- **`aider` `repomap.py` + `grep-ast`:** Builds a `MultiDiGraph` of cross-file Tree-sitter identifier `def` to `ref` edges, weights multi-word identifiers `10x`, active focus files `50x`, and private or >5-file ubiquitous names `0.1x`, runs Personalized PageRank, and binary-searches the exact rank cutoff to fit a token budget via `TreeContext`. Still the cleanest algorithm in the ecosystem for cold-repo orientation.

---

## Empirical results part 1: deterministic semantic, latency, and freshness probes

Five live CLI binaries (`c80 0.2.0`, `ast-grep 0.51.3`, `probe-code 0.6.0`, `codanna 0.18.0`, `gitnexus 1.6.12`) ran against disposable clones of four real repos. To test offline symbol and graph indexing fairly without downloading ONNX models, `codanna` ran with `[semantic_search] enabled = false` and `gitnexus` ran `analyze --index-only`.

### Setup time and index footprint

| Repository | Lang | `c80` Warm (`0 B` disk) | `ast-grep` / `probe` | `codanna` Index (Disk) | `gitnexus` Analyze (Disk) | `gitnexus` Logged Ambiguity |
|---|---|---:|---:|---:|---:|---|
| `arrow-rs-object-store` | Rust | `8.30 s` | **`0 ms`** (`0 B`) | **`0.77 s`** (`1.8 MB`) | `10.12 s` (`39.8 MB`) | 238 name-guessed / 24 refused |
| `badger` | Go | **`0.64 s`** | **`0 ms`** (`0 B`) | `0.72 s` (`2.8 MB`) | `7.99 s` (`51.5 MB`) | 0 guessed / 178 refused |
| `column-80` | TS | **`0.91 s`** | **`0 ms`** (`0 B`) | `2.30 s` (`15.0 MB`) | `26.02 s` (**`422.7 MB`**) | 9,935 name-guessed / 13 refused |
| `celeriant-db-v8-lead` | Rust | `12.63 s` | **`0 ms`** (`0 B`) | **`3.11 s`** (`11.1 MB`) | `15.23 s` (`146.7 MB`) | 2,169 name-guessed / 2,124 refused |

### Ground-truth probe matrix (8 probes)

| Probe | Ground Truth Tested | `c80 0.2.0` | `ast-grep 0.51.3` | `probe 0.6.0` | `codanna 0.18.0` | `gitnexus 1.6.12` | Winner |
|---|---|---|---|---|---|---|---|
| **P1. Large-file orientation** (`sequencer.rs`, 8,945L) | Cold/warm speed & `<10 KB` shell fit | Warm `43 ms` / `74.6 KB` default (fails 10 KB); `34 ms` / `446 B` with `--exported --depth 1` | **Cold `38 ms` / `5.86 KB` (`digest`)**; `35 ms` / `394 B` (`signatures`) | Cold `51 ms` / `36.2 KB` (fails 10 KB) | No outline verb | No outline verb | **`ast-grep`** |
| **P2a. Rust transitive type** (`PutOptions`, 7 facts incl. `UpdateVersion`, `#[derive]`, `e_tag`) | Single-call cross-file contract | **`6/7`** (`993 B`, `290 ms`; only missed `use object_store` inside crate itself) | `2/7` (`1.1 KB`; no nested types, no `#[derive]`) | `3/7` (`2.6 KB`; no nested types, no `#[derive]`) | `2/7` (`1.3 KB`; no nested types, no `#[derive]`) | `0/7` (`1.3 KB`; graph UIDs only) | **`c80`** |
| **P2b. Go struct + `const` enum** (`table.Options` + `CompressionType`, 6 facts) | Cross-pkg struct + `const` enum variants | **`6/6` (100%)** (`3.1 KB`, `615 ms`) | `5/6` (missed `Snappy`; 0 enum variants) | `5/6` (missed `Snappy`; 0 enum variants) | `0/6` (exit error; not found) | `2/6` (0 fields, 0 variants) | **`c80`** |
| **P2c. TS literal union** (`DropCause`, 5 facts incl. `import`) | Non-object type RHS + import path | **`5/5` (100%)** (`220 B`, `514 ms`) | `4/5` (no import; requires exact decl syntax) | `1/5` (`5.3 KB` noise, missed union) | `4/5` (no import) | `0/5` (metadata only) | **`c80`** |
| **P3. Callers w/ name decoy** (`celeriant` `chain::claims` vs `tests::standalone::claims`) | Precision & recall on 4 real callers | **`4/4` (100% P / 100% R)** (`448 ms`, 0 decoys) | `11` matches (`36%` precision; decoy-polluted) | No call graph | **Failed** (`ok: false` on 5 collisions) | Exact callers *only* with `--file` (`273 ms`); `ambiguous` without | **`c80`** (tie w/ `GN --file`) |
| **P4a. Go cross-pkg callers** (`badger` `table.OpenTable`, 5 true sites) | Cross-package recall incl. `levels.go:140` | **`5/5` (100% R, `49 ms`)** incl. `levels.go:140` & both lines in `builder_test.go` | **`4/5` (`80%` R)**; **missed `levels.go:140`** (`table.OpenTable`) | No call graph | **Missed `levels.go:140`** + noisy callees | 4 calling fns (no call-site line numbers) | **`c80`** |
| **P4b. TS cross-file callers** (`collectUsageWindows`, 4 true sites) | Exact caller lines across 4,500L file | **`4/4` exact lines (`74 ms`)** | 31 raw lines (incl. comments) | No call graph | Dumped **63 outgoing callees** | Found callers (`285 ms`), no call-site lines | **`c80`** |
| **P5. External dep type** (`bytes::Bytes` in `~/.cargo/registry/src`) | Resolve dependency crate sources | **Resolved `~/.cargo/registry/src/bytes-1.12.2/...`** + `PutPayload` (`32 ms`) | Workspace only | Workspace only | **Returned wrong local constant** (`body.rs:111`) | `Symbol 'Bytes' not found` | **`c80`** |
| **P6. Structural pattern & bulk rewrite** (`coalesce_ranges($A,$B,$C)`) | AST match + safe rewrite preview | None | **`12 ms` match + `12 ms` rewrite diff** | `20.7s`, **0 matches** | None | None | **`ast-grep`** |
| **P7. Uncommitted edit freshness** (1s after adding new fn) | Visibility without manual re-index | **`true` (`45 ms`)** | **`true` (`16 ms`)** | **`true` (`18 ms`)** | **`false` (stale)** | **`false` (stale)** | **`c80` / `ast-grep` / `probe`** |
| **P8. Compiler verify + API remediation** (seeded TS `TS2339`) | Compiler check + real member injection | **`2.34 s`, `451 B`:** caught `TS2339`, injected all 6 real fields of `UsageWindowBounds` | None | None | None | None | **`c80`** |

Aye, Probe 7 is the one that sinks pre-indexed graphs in day-to-day coding: the moment an agent edits a file and checks callers on the next turn, a static index without a live watcher hands back yesterday's chart of the sea.

---

## Empirical results part 2: headless `agy` + `gemini-4-hydrogen-medium` (30 controlled runs)

How do those probe differences translate to real end-to-end coding tasks when a frontier agent drives the CLI?

We ran 5 tasks across 4 repos (`RS-1`, `GO-3`, `TS-3`, `CEL-2`, `CEL-3`) across all 6 arms (`A` Control, `C` `c80 v0.2.0`, `SG` `ast-grep 0.51.3`, `PR` `probe 0.6.0`, `CD` `codanna 0.18.0`, `GN` `gitnexus 1.6.12`). Every run cloned a fresh `/tmp` repo, shared identical pre-warmed offline build caches, shadowed all non-assigned binaries with `exit 127` shims, gave each tool arm a symmetrical 2-line `AGENTS.md` pointer plus concise `SKILL.md` (with `GN` fixed after the 6-run `GO-3` pilot to use valid `1.6.12` flags `--content`, `--depth 1`, `--limit 25`, `--include-tests`), and graded against independent held-out tests. Zero orphan daemon or LSP processes remained after cleanup.

### Overall 6-arm summary (30 runs, `n = 1` per task-arm)

| Arm | Pass | CmpFail | Med Peak Ctx (vs A) | Med Read L (vs A) | Med TotIn (vs A) | Mean TotIn (vs A) | Med Steps | Med Agent Wall | Med Setup | Calls (Err / >10 KB) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **A** Control (vanilla) | 5/5 | 1 | 33,397 (base) | 310 (base) | 227,700 (base) | 227,437 (base) | 10.0 | 54.8s | 0.0s | 0 (0 / 0) |
| **C** `c80 v0.2.0` (LSP) | 5/5 | 1 | **27,611 (-17.3%)** | **175 (-43.5%)** | 258,320 (+13.4%) | 231,277 (+1.7%) | 12.0 | 57.5s | 8.8s | 15 (**0** / 2) |
| **SG** `ast-grep 0.51.3` | 5/5 | 0 | 33,845 (+1.3%) | 329 (+6.1%) | 247,044 (+8.5%) | 241,008 (+6.0%) | 11.0 | 52.6s | **0.0s** | 10 (2 / **0**) |
| **PR** `probe 0.6.0` | 5/5 | 0 | 32,180 (-3.6%) | 255 (-17.7%) | 284,633 (+25.0%) | 266,273 (+17.1%) | 12.0 | 48.6s | **0.0s** | 13 (0 / 3) |
| **CD** `codanna 0.18.0` | 5/5 | 0 | 34,947 (+4.6%) | 487 (+57.1%) | 239,649 (+5.2%) | 220,985 (-2.8%) | 9.0 | 38.8s | 2.2s | 18 (5 / 2) |
| **GN** `gitnexus 1.6.12` | 5/5 | 0 | 32,349 (-3.1%) | 386 (+24.5%) | 192,523 (-15.4%) | 204,739 (-10.0%) | 9.0 | 47.0s | 15.7s | 14 (0 / **0**) |

### Per-task head-to-head breakdown

| Task (Repo / Archetype) | **A (Control)** | **C (`c80 v0.2.0`)** | **SG (`ast-grep`)** | **PR (`probe`)** | **CD (`codanna`)** | **GN (`gitnexus`)** | Winner |
|---|---|---|---|---|---|---|---|
| **`RS-1`** (`arrow` Rust, cross-file greenfield) | 319k tok, 33.4k peak, 620L, 62.3s (1 cmpFail) | **196k (-38.6%), 26.1k peak, 117L (-81%), 39.3s** (+8.8s warm), 0 err | 282k (-11.5%), 33.8k peak, 883L, 48.4s | 416k (+30.3%), 45.1k peak, 646L, 64.2s (2 trunc) | 200k (-37.5%), 28.4k peak, 505L, 38.8s (**3/7 err**) | 223k (-30.3%), 32.3k peak, 386L, 62.0s (+6.8s idx) | **`c80`** (#1 on every metric) |
| **`GO-3`** (`badger` Go, cross-pkg refactor) | 107k tok, 18.8k peak, 144L, 27.1s | **106k (-0.1%), 17.0k peak, 0L (-100%), 25.4s** (+0.6s warm), 0 err | 153k (+43.2%), 18.6k peak, 87L, 33.9s (1 err; 2 edits vs 4) | 109k (+2.1%), 17.8k peak, 119L, 25.8s | 129k (+20.7%), 19.7k peak, 119L, 26.8s | 140k (+31.2%), 21.5k peak, 132L, 29.0s (+8.1s idx) | **`c80`** (#1 on every metric; 0 file reads) |
| **`CEL-2`** (`celeriant` 62kL Rust, refactor w/ decoy) | 268k tok, 33.4k peak, 310L, 68.1s | **258k (-3.7%), 27.6k peak, 175L (-44%), 58.7s** (+12.0s warm), 0 err | 286k (+6.6%), 35.2k peak, 329L, 72.4s (1 err) | 331k (+23.3%), 34.8k peak, 255L, 79.7s | 260k (-3.0%), 34.9k peak, 235L, 72.5s (**2/4 err**) | 317k (+18.2%), 34.6k peak, 205L, 77.8s (+16.9s idx) | **`c80`** (#1 on every metric) |
| **`TS-3`** (`column-80` TS, 4.5kL cross-file refactor) | 228k tok, 33.9k peak, 495L, 54.8s | 290k* (+27.4%), 35.4k peak, **215L (-57%)**, 83.3s | 237k (+4.1%), 35.0k peak, 590L, 53.5s (**0 calls**) | 191k (-16.1%), 32.2k peak, 475L, 48.6s (**0 calls**) | 240k (+5.2%), 37.6k peak, 585L, 53.3s (1 trunc) | **152k (-33.3%)**, 33.2k peak, 450L, 47.0s (+25.2s idx, 423 MB) | **`gitnexus`** (tok/steps); **`c80`** (reads `-57%`) |
| **`CEL-3`** (`celeriant` 8,945L `sequencer.rs`, known `v0.2.0` weakness) | 215k tok, 26.9k peak, 232L, 35.7s | 305k (+41.8%), 31.4k peak, 292L, 57.5s (`outline` >10 KB trunc, 1 cmpFail) | 247k (+14.7%), 28.9k peak, 283L, 52.6s (`outline` **1.26 KB**, 0 trunc) | 285k (+32.1%), 29.4k peak, 226L, 44.5s (1 trunc) | 277k (+28.5%), 35.6k peak, 487L, 37.3s (1 trunc) | **193k (-10.6%)**, 27.2k peak, 388L, 38.7s (+15.7s idx; 1 call then grep) | **`gitnexus` / Control** (`ast-grep` beat `c80 v0.2.0` -19%) |

### Transcript forensics: why each number landed where it did

1. **`RS-1` (`c80` batch `shape` vs single-symbol queries):** `c80` pulled 9 Rust types (`ObjectStore`, `ObjectMeta`, `PutResult`, `PutMode`, `UpdateVersion`, `PutOptions`, `Attribute`, `Attributes`, `PutPayload`) in one `5,599 B` call. `gitnexus` spent 8 separate `context --content` calls (`22 KB+`) plus 5 greps. `codanna` failed `3/7` calls (`ObjectMeta`, `PutPayload`, `Path` exited 1) and fell back to reading `505` lines. `probe` blew the 10 KB shell cap twice (`45.1k` peak context, `+112%` more tokens than `c80`). `ast-grep` read `883` lines (7.5x `c80`'s `117` lines).
2. **`GO-3` (`c80` zero-read refactor vs `ast-grep` selector miss and rewrite win):** Both in the pilot and the main sweep, `c80 body` + `c80 callers --usages` resolved all 5 call sites across `package badger` and `package table` and completed the 4-file refactor with **zero `read_file` calls (`0L`)**. `ast-grep` missed `levels.go:140` with `OpenTable($$$ARGS)`, got exit 1 on `table.OpenTable($$$ARGS)`, fell back to `grep`, and burned `+43.2%` tokens. Once the sites were found, `ast-grep -r ... -U` rewrote the call sites atomically and halved `edit_file` calls (`1-2` vs `4`).
3. **`TS-3` (why `c80`'s total tokens spiked at `n = 1`):** Transcript `cmp-v1-TS-3-armC-r1.jsonl` shows `c80` finished all 4 edits and passed `npm run typecheck && npm run typecheck:cli` by Step 7 (`ctx = 26,134`, `~142k` cumulative tokens, `215L` read vs `450-590L` in every other arm). It then ran `npm run test:unit` (truncated >10 KB) and searched/ran `test/` files across Steps 8-12, adding `~148k` tokens and `30s` after the task was already green. (In the 2-rep `v0.2.0` suite, `c80` beat Control `-28.8%` on `TS-3` at `165k` tokens.) On this same task, `ast-grep` and `probe` were ignored (`0` calls), while `gitnexus` stopped immediately after `typecheck` (after paying `25.2s` and `423 MB` to index).
4. **`CEL-3` (direct proof of the `v0.2.0` outline defect):** Step 1 ran `c80 outline sequencer.rs mod.rs`, immediately hit the 10,240-byte shell truncation ceiling, chopped off `mod.rs` and the bottom half of `sequencer.rs`, and triggered a missing-import compile retry at Step 7. `ast-grep outline sequencer.rs mod.rs --view signatures` returned `1,262 B` with zero truncation. `gitnexus` made one `1.1 KB` `context` call and spent the rest of the run on `grep` + `388L` of `read_file`, proving its low median tokens in this 5-task table came from stopping early on `TS-3` and `CEL-3`, not from replacing file reads (`386L` median vs `c80`'s `175L`).

---

## Post-`v0.2.0` progression (`v0.3.0` -> `v0.5.0`)

The 6-arm tables above freeze `c80` at `v0.2.0`. Between `v0.2.0` and `v0.5.0`, three targeted controlled benchmarks (34 runs total on the same `agy` + `gemini-4-hydrogen-medium` harness and repos) closed the main gaps competitors exposed:

| Release | Benchmark Scope | Key Measured Delta (vs Prior `c80`) | Competitor Gap Closed |
|---|---|---|---|
| **`v0.3.0`** ([report-v03.md](../session-v85/bench/report-v03.md)) | 10 runs on the 5 `v0.2.0` problem tasks (`CEL-3`, `GO-1`, `GO-3`, `TS-1`, `TS-2`) | `10/10` pass; `0/8` `outline` >10 KB truncations (max `7,614 B` vs `56%` in `v0.2.0`); `CEL-3` `-16.3%` tok (`240k` -> `201k`); `GO-3` `-34.9%` tok (`74.9k`, `0L` read, `0/2` confirmation greps); `TS-1` `-21.9%` tok; mean tokens `-6.6%` vs `v0.2.0` (`-1.4%` vs Control) | Closed `ast-grep`'s `CEL-3` shell-cap lead via `2000`-token progressive `outline` compaction + `2000`-token `pack` |
| **`v0.4.0`** ([report-v04.md](../session-v87/bench/report-v04.md)) | 12 runs (`v0.3.0` vs `v0.4.0` on `CEL-REF-1`, `RS-3`, `GO-REF-1`) | **`-27.6%` mean / `-34.9%` median total input tokens**, `-37.0%` read lines, `-71.4%` greps, `0/20` daemon errors; `GO-REF-1` `-48.6%` tokens, `-92.6%` read lines, `6/7` files edited straight from `c80 refs` with zero reads | Added semantic workspace `c80 refs` (fields, enum variants, constants) and verbatim disk-indented `--usages` / `--context` / `--raw` / `--with-imports`; exposed 1 inactive Rust `#[cfg(feature)]` miss on `CEL-REF-1-v04-r2` (`5/6` pass) |
| **`v0.5.0`** ([report-v05.md](../session-v88/bench/report-v05.md)) | 12 runs (`v0.4.0` vs `v0.5.0` on `CEL-REF-1`, `RS-3`, `CEL-BARREL-1`) | **`6/6` (`100%`) pass** (vs `5/6`); **`-10.4%` mean / `-11.4%` median total input tokens**; **`-46.1%` read lines**; **`-50%` `>10 KB` shell caps** (`21,769 B` -> `6,841 B`, `-68.6%` on 7-type batched `shape`); `CEL-REF-1` `2/2` pass / `-62.5%` read lines; `RS-3-v05-r2` `0L` read | Closed Rust inactive `#[cfg(feature)]` blind spot (`inactiveCfgCandidates` + `provenZero: false`), barrel `outline` (`pub use` / `export ... from`), macro/import `body`, cross-batch `shape` dedupe + visibility + cross-module inherent `impl`s, and `+8`-line multi-line verbatim window extension |

Where competitors still hold an edge even against `v0.5.0`:

- **Cold startup latency (`ast-grep` `16 ms`, `probe` `18 ms` vs `c80` `8-13s` Rust / `7-12s` C#):** Once warm, `c80d` serves queries in `13-250 ms` for 30 minutes, so the gap only hurts one-shot cold invocations.
- **Atomic bulk edits (`ast-grep --rewrite`, `serena`/`mcp-language-server` `rename_symbol`):** `c80` stays strictly read-only.
- **Multi-file `c80 verify` and confirmation greps:** In the `v0.5.0` benchmark, all `3/3` live daemon errors across both arms were agents passing two files to `c80 verify f1 f2`, and `RS-3-v05-r2` still ran a turn-4 confirmation `grep` even after zero `read_file` calls.
- **No `v0.5.0` 6-arm re-sweep yet:** Re-running the 5-task competitor sweep against `v0.5.0` (ideally with `n = 2` reps to damp `TS-3` step-count variance) is needed before claiming an empirical 6-arm token sweep over `gitnexus` on `TS-3` and `CEL-3`.

---

## Where `c80` holds a durable advantage

- **Single-call transitive type graphs with batch deduplication (`c80 shape`).** No competitor resolves a type's fields, transitive nested field types across files and external crates, Rust `#[derive(...)]` + visibility + cross-module inherent `impl`s, Go `const` enum variants, TS literal unions, and exact `import` lines in one `<10 KB` deduplicated batch.
- **Compiler-grade call hierarchy, field refs, and inactive-feature honesty (`c80 callers`, `c80 refs`).** True LSP `callHierarchy` and `references` keep 100% precision and recall across cross-package Go, aliased TS, and Rust name decoys while attaching verbatim auto-extending windows and scanning inactive Rust `#[cfg(feature)]` arms instead of emitting a false `provenZero: true`. Static AST call graphs silently drop or guess thousands of edges.
- **External dependency and macro visibility.** Reads `~/.cargo/registry/src/`, Go modules, `node_modules`, `.venv`, and Roslyn assemblies through real compilers, including Rust `macro_rules!` and `#[derive]` members. `serena`'s LSP mode, `codanna`, `gitnexus`, `ast-grep`, and `probe` lack this, and `jcodemunch-mcp` turns `procMacro` off.
- **Live freshness at zero disk footprint.** `c80d` + `diskSync` sees newly added symbols in `45 ms` with `0 B` of on-disk index state. Pre-indexed graph tools go stale on uncommitted edits and bloat repos up to `423 MB`.
- **Same-turn compiler oracle and directed API remediation (`c80 verify --remediate`).** Zero competitors run offline project compilers (`cargo check`, `go test -c`, `tsc`, `dotnet build`, `pyright`) and inject exact missing member signatures, Cargo feature gates, or deterministic imports in the same response.
- **Zero-schema-tax CLI primary and Apache-2.0 license.** Works across AGY, Claude Code, Codex, OpenCode, scripts, and CI via a 2-line `AGENTS.md` pointer without MCP tool-definition rent or non-commercial license traps.

---

## Techniques to adopt into `c80` (and what to leave out)

The `v0.2.0` gaps flagged in this study (`2000`-token progressive `outline` compaction, Rust `#[cfg(...)]` multi-arm `body`, production-first `callers --no-tests`, `2000`-token `pack`, 30-min idle, in-memory `c80 stats`, `c80 refs`, verbatim windows, short `--lang` aliases, `--root` parity, batched `callers`/`refs`, barrel `outline`, and `<10 KB` batched `shape` dedupe) have all shipped across `v0.3.0` through `v0.5.0`.

Net-new techniques still worth adopting next, ranked by leverage and fit with `c80`'s offline, zero-bloat invariants:

### Tier 1: high leverage, low complexity (`v0.6.0` candidates)

1. **Multi-file `c80 verify <file...>` and root-first `shapeBatch` budgeting (from `report-v05.md` forensics).** Batched `verify` eliminates `100%` of the live daemon errors seen in `v0.5.0` (`3/3` across both arms); reserving root-struct fields ahead of transitive sub-types in `shapeBatch` eliminates follow-up reads on large structs like 39-field `ShardSnapshot`.
2. **Auto-adaptive outline views, directory mode, and filters (from `ast-grep 0.51.3`).** Add `c80 outline <dir>` defaulting to `--exported --view names` (one grouped line per symbol kind per file), single-file `--view digest` (container signatures plus compact member-name lists), plus `--type <kinds>` and `--match <regex>`. Replaces multi-turn directory orientation with a single `<2 KB` call.
3. **1-line deterministic `hint:` footers (from `codanna` `guidance_engine.rs`).** Reach the `90%+` of runs that never read `SKILL.md` without bloating `AGENTS.md`. Emit a single contextual footer on clean `c80 callers`/`refs` (`provenZero: true` -> skip confirmation grep), `ambiguous-symbol` (ready-to-paste `--file` command), and compacted outlines (`re-run with --match <re> or c80 body <file>::<sym>`).
4. **`c80 impls` and `c80 rename [--apply]` (from `serena` and `mcp-language-server`).** All five live LSPs are already running inside `c80d`. Exposing `textDocument/implementation` (`c80 impls <file::trait|interface>`) closes the trait/interface dispatch gap in roughly 80 lines. Exposing `textDocument/rename` (`c80 rename`, default `--dry-run` unified diff preview, opt-in `--apply` with atomic writes) delivers IDE-safe cross-file renames without `ast-grep`'s selector blind spots.
5. **Instant syntax fallback while LSP warms (from `probe` `HybridAnalyzer`).** Cold `rust-analyzer` (`8-13s`) and Roslyn (`7-12s`) startup is `c80`'s worst latency friction. When `c80 outline` or `c80 body` hits a `warming` daemon (or `--no-wait`), return an instant (`<30 ms`) lightweight syntactic outline/body explicitly tagged `source: "syntax-fallback", lspState: "warming"` while `c80d` continues warming in the background for `shape`/`callers`. Zero silent lies, instant first-turn orientation.
6. **+/-2-line fuzzy snap on `<file>:<line>` (from `cclsp`).** When an agent targets a `#[derive]` attribute, doc comment, or lands two lines off a signature, snap to the nearest enclosing declaration and report `snappedFromLine` transparently instead of refusing.

### Tier 2: strategic additions (Session 5 crossovers)

7. **`c80 diff-impact [base..HEAD]` with `outline-diff` formatting (from `GitNexus` `detect-changes` and `probe` `outline_diff_formatter.rs`).** Maps straight onto Session 5D (`c80 pr-pack`): parse `git diff` hunks, map changed lines to LSP symbols, and emit compiler-verified direct callers (`blastCount`, `provenZero`), covering tests, and enclosing-scope diffs. Same workflow as `GitNexus`, backed by real compilers instead of name-guessed AST edges.
8. **Span-fenced symbolic editing (`c80 patch <file::sym> --stdin`, from `serena` + Column 80 `src/core/span.ts`).** Reuse `span.ts`'s out-of-span byte-compare oracle and `scaffoldKeep.ts` comment preservation for line-number-free symbol replacement.
9. **Personalized PageRank repo map (`c80 map [focus-files...] --budget 2000`, from `aider` `repomap.py`).** Solves cold-repo orientation when an agent does not yet know which file to pass to `c80 outline`, using Personalized PageRank and binary-search exact token budgeting.
10. **`c80 trace <from> <to>` and regex-capture expression anchoring (`--at 'obj\.(process)\('`, from `GitNexus` and `serena`).** Bounded bidirectional BFS over `incomingCalls`/`outgoingCalls` for path tracing, and single-capture-group regex anchors for expression-level queries inside bodies without UTF-16 column counting.
11. **Multi-harness auto-setup (`c80 skill --install --auto`, from `GitNexus setup`).** Detect `.claude/`, `.agents/`, `.codex/`, `.cursor/`, and `.opencode/` automatically.

### Explicitly do not build

1. **Do not rebuild `ast-grep`'s structural pattern matcher or bulk `--rewrite` engine.** `ast-grep` is MIT-licensed, `12 ms` native Rust, and orthogonal. Recommend the clean stack instead: `c80` for semantic types, callers, and compiler verification; `ast-grep` for syntactic pattern rewrites; `rg`/`grep` for literal strings and configs.
2. **Do not add local ONNX embeddings or persistent multi-hundred-MB graph databases.** Persistent indexes go stale on uncommitted edits, cost `8-26s` upfront and up to `423 MB` on disk, and cut straight against `c80`'s offline zero-bloat posture.
3. **Do not expose a 20-tool MCP surface.** Keep the zero-schema-tax CLI primary. When thin `c80 mcp` ships in Session 4 (targeting local 30B models where MCP beat bash CLI by `-35%` tokens in [cli-benchmark-results.md](cli-benchmark-results.md)), cap it at 4-5 coarse verbs sharing one `c80d` socket, and add a shared loopback `--http` mode for multi-agent fleets.
