# `c80` CLI & MCP Roadmap (5 Sessions)

This roadmap breaks [agent-cli-mcp-plan.md](agent-cli-mcp-plan.md) into bounded autonomous `/implementation-loop` sessions with explicit exit bars and empirical stop gates.

Concept and evidence live in [agent-cli-mcp.md](agent-cli-mcp.md). Technical architecture and invariants live in [agent-cli-mcp-plan.md](agent-cli-mcp-plan.md). Published empirical falsification data lives in [cli-benchmark-results.md](cli-benchmark-results.md). Agent skill template: [c80-cli/SKILL-template.md](c80-cli/SKILL-template.md). Draft launch post: [c80-cli/release-post.md](c80-cli/release-post.md).

## Session Overview

| Session | Focus | Goal file | Status |
|---|---|---|---|
| **1** | Pure-Node build, zero-LSP `verify`, `c80d` daemon + `diskSync` + `tsWorker`, `shape`, per-file `verify --remediate` | [docs/c80-cli/01-daemon-verify-shape/goal.md](c80-cli/01-daemon-verify-shape/goal.md) | **Done** (`a26668c`, `e608148`) |
| **Early Gate** | Multi-arm falsification benchmark across Rust, Go, and TypeScript (`qwen3-coder:30b`/OpenCode 65 runs + `gemini-4-hydrogen-medium`/AGY 44 runs + `neon` dogfooding) | [docs/cli-benchmark-results.md](cli-benchmark-results.md) | **Done — Conditional-Go** (`abd8ed6`) |
| **2** | **`c80 shape` hardening** (`file:line`, Rust `#[derive]`, Go fixes, TS literal unions, `--file` disambiguation, batch mode) + **headless call hierarchy & `c80 callers`** + standalone `@utilitydelta/c80` npm CI/CD (`c80-v0.1.0`) | `session-v82/goal.md` | **Done** (`d84f16b`, `d49f41e`) |
| **3 (`v0.2.0`)** | Navigation verbs (`c80 outline`, `c80 body`, `c80 pack`), `4000`-token frontier `shape` default, and 48-run controlled benchmark across 4 real repos | `session-v83/goal.md` | **Done** (`0713485`) |
| **4A** | Standalone **C# Roslyn** LSP navigation across every CLI verb (`shape`, `outline`, `body`, `callers`, `pack`, `verify --remediate`, `warm`, `status`, `stop`), offline discovery, `.slnx`/`.sln`/`.csproj` | `session-v84/goal.md` | **Done** (`173374d`) |
| **4B (`v0.3.0`)** | Release polish: benchmark fixes (`outline` progressive compaction, Rust `#[cfg]` `body` variants + `shape` dedupe, relative `shape` headers, production-first `callers`/`pack` + `--no-tests`, `pack` shell-safe defaults), 30-min idle timeout, in-memory `c80 stats`, updated docs/skill/pointer | `session-v85/goal.md` | **Done** (`f408711`, `c80-v0.3.0`) |
| **4C (`v0.4.0`)** | **Direct-to-Edit Confidence:** verbatim disk-indented `--usages`, `--context <n>`, `--raw`, `--with-imports`, and workspace `c80 refs` across all 5 LSP languages | `session-v87/goal.md` | **Done** (`9a128eb`, `c80-v0.4.0`) |
| **4D (`v0.5.0`)** | **Production Hardening:** inactive Rust `#[cfg(feature)]` honesty, `--root` / short `--lang` / batched `callers` & `refs` / `shape --budget 0`, barrel `outline` & macro/import `body`, `shape` batch dedupe + visibility + cross-module inherent `impl`s, multi-line verbatim windows, `body --budget` | `session-v88/goal.md` | **Done (`v0.5.0`)** |
| **4E (`v0.6.0`)** | **Zero-Filepath Discovery, Filtered Outlines & Shell-Safe Budgeting:** batched `c80 find <query...>` + bare-symbol targets across all 5 LSPs, `outline --match`/`--kind`/`<dir>`, `refs` `definitionWindow`/`--no-def`, `pack --usages` budget reservation, batched `body --with-imports` dedupe, `2200`-token shell-safe defaults | `session-v91/goal.md` | **Done (`v0.6.0`)** |
| **4F (`v0.7.0`)** | **Rust `impl` Addressing, Line-Centered Body Slicing, Wrapper-Macro Visibility & Barrel Parity:** Rust `impl Type`/`Trait for Type`/bare `impl` body addressing + generic tolerance, line-centered `body <file>:<line>` (`anchoredLine`), `cfg_*!` wrapper-macro `outline`/`body` + `macro_rules!` fallback, kind-tagged `ambiguous-symbol` (`[field]`/`[method]`), `refs`/`callers` `pub use` barrel parity, `c80d` version-mismatch auto-restart, `P3c-F1`/`P3c-F2` | `session-v92/goal.md` | **Done (`v0.7.0`)** |
| **4G (`v0.7.1`)** | **Epistemic Honesty, Multi-Workspace Hygiene & Trait-Dispatch Disambiguation:** Rust trait-impl `provenZero: false` + detached-file `provenZero: false`, zero-mutation/bounded multi-workspace Rust discovery (`SKIP_DIRS` `spikes`/`scratch`/`sessions`, never create `Cargo.lock`), `--root` workspace preference in `shape`, `Trait::method` vs `impl Trait for Type::method` disambiguation, `callers --budget`, `session-v92` `P3c-F1`–`P3c-F3` | `session-v93/goal.md` | **Done (`v0.7.1`)** |
| **4H (`v0.7.2`)** | **Sandbox Resilience, `--root` Validation, Budget-Footer Hygiene, File-Header Body, Rust `find` Completeness, `--actor` & Ergonomic Parity:** PID-namespace-aware daemon locks + bounded 1-shot disconnect retry, upfront `--root` directory validation, `--actor <id>` on all 9 recorded commands, shell-safe truncation footers (no `--budget 0` coaching), file-header `body <file>:1` + honest non-`ENOENT` I/O errors, Rust `find` `#` all-symbols & `macro_rules!` `kind: "macro"`, multi-file `verify <file...>`, `shape <file>::<Type>` & `--file <dir>`, inactive-`#[cfg]` `outline` hint | `session-v94/goal.md` | **Done (`v0.7.2`)** |
| **4I (Deferred)** | Thin `c80 mcp` stdio adapter (for OpenCode/local models), optional `--no-wait` harness hooks, optional `c80 tests` | `docs/c80-cli/04-roslyn-mcp-hooks/goal.md` | Deferred |
| **5** | High-leverage crossovers (human picks 1-2 after dogfooding: VS Code bridge, `implement`, `dictate`, or `pr-pack`) | `docs/c80-cli/05-crossovers/goal.md` | Gated on S4 |

---

## Session 1: Build Foundation, `c80d` Daemon, `verify`, and `shape` — **DONE**

Goal file: [docs/c80-cli/01-daemon-verify-shape/goal.md](c80-cli/01-daemon-verify-shape/goal.md).

Shipped on `feat/c80-cli` (`a26668c`) plus Session 3 pilot/dogfood fixes (`e608148`: text-mode `--remediate` rendering, target-file warnings beneath `clean:`, `C80_DEBUG=1` stderr gate, and Go `found packages` oracle parsing). All 15,705 unit/CLI tests green, zero `vscode` imports in CLI bundles, zero edits to `src/vscode/*` or `test/blind*.test.cjs`, zero orphan daemons across 109 benchmark runs.

---

## Session 3 (Run Early After S1): Falsification Benchmark & Go/No-Go Gate — **DONE (CONDITIONAL-GO)**

Published results: [docs/cli-benchmark-results.md](cli-benchmark-results.md).

We ran the falsification gate immediately after Session 1 (before investing in `callers`, `tests`, Roslyn, or MCP) across **109 controlled runs** (`65` on local `qwen3-coder:30b`/OpenCode + `44` on `agy`/`gemini-4-hydrogen-medium`) plus live Rust dogfooding by `neon` on `celeriant-db-v8-lead`:

- **Raw coordinate-based LSP (`Arm B`) failed catastrophically** on `qwen3-coder:30b` (`0/10` pass, `71%` schema error rate, `22` compile failures), validating `c80`'s core premise.
- **Weak 30B local models failed passive adoption (`0%` CLI) and compulsively double-read (`49` CLI / `25` MCP)** — aggregate pass rate tied Control (`2/9`), though thin MCP cut double-reads `-49%` and tokens `-35%` vs bash CLI.
- **Capable agents (`agy` + `gemini-4-hydrogen-medium`) proved large efficiency gains once activated via a 2-line `AGENTS.md` pointer (`6/6` adoption vs `5/18` passive skill alone):** median **`-60%` read lines** (`297L` vs `744L`; **`-97%` on `RS-2`**!), **`-29%` total input tokens** (`-50%` on `TS-2`!), **`-17%` peak context**, **`-23%` tool calls**, and **`0/6` compile failures** (vs `7/18` Control).
- **Go was the sole token regression (`+26%` `GO-1`, `+44%` `GO-2`)**, caused directly by Go `c80 shape` bugs (`6/11` `not-found` on real structs `Options`/`Iterator`/`Item`, empty bodies on `pkg.Type`, unexported methods starving `MEMBER_CAP`, missing `const` enums).
- **Live dogfooding (`neon` on `celeriant-db-v8-lead`)** confirmed `c80 shape` saves real context and doubles as an API-surface smell check, rated `c80 verify --remediate` secondary to `cargo check`, and unpromptedly asked for **`c80 callers`** for cross-module Rust refactoring.

**Roadmap changes driven by Session 3 evidence:**
1. Pull **six audited `c80 shape` fixes** to the front of Session 2 (Phase 1) so Rust, TS, and Go eliminate forced confirmation reads.
2. Keep **`c80 callers`** as Session 2 Phase 2 (highest real-world pull).
3. **Defer `c80 tests`** out of Session 2 into optional Session 4 scope — agents across all 109 benchmark runs and live `celeriant-db-bots` usage already prefer repo-native test runners (`cargo test`, `go test`, `npm test`, `scripts/ff.py`).
4. Require a **2-line `AGENTS.md` pointer** alongside `SKILL.md` in harness packs (progressive-disclosure skills alone hit only 28% activation on `hydrogen`).

---

## Session 2: `c80 shape` Hardening + Headless Call Hierarchy & `c80 callers` - **DONE (Go Re-Benchmark Pending)**

Goal file: `session-v82/goal.md`. Agent skill template & 2-line `AGENTS.md` pointer: [docs/c80-cli/SKILL-template.md](c80-cli/SKILL-template.md). Draft launch post: [docs/c80-cli/release-post.md](c80-cli/release-post.md).

Shipped on `feat/c80-cli` across 3 phases (8 review/triage passes, 22 defect groups closed, 0 remaining DO items, 2 minor deferrals in `session-v82/scraps.md`). Eliminates every confirmation-read defect exposed by the 109-run audit and ships the caller-direction refactoring command across Rust, Go, TypeScript/JS, and Python (leaving C# Roslyn for Session 4).

Verification snapshot: `npm run typecheck`, `npm run typecheck:cli`, `npm run build:cli` green (~992 KB across `dist/c80.cjs`, `dist/c80d.cjs`, `dist/tsWorker.cjs`, 0 `vscode` code refs); **21/21** live real-repo dogfooding checks pass in `7.09s` across `column-80`, `arrow-rs-object-store`, and `badger`; **370/376** `test/c80*.test.cjs` pass (0 fail); **15,886/16,232** `npm run test:unit` pass (0 fail); **0** edits to `src/vscode/*` or `test/blind*.test.cjs`; **0** live orphan processes.

- **Phase 1 (`c80 shape` Zero-Confirmation-Read Hardening — Implemented):**
  - Emit `file:line` (`definedLine`, 1-based) in `ShapeResult` and text header (`TypeName (lang) in /path/to/file:LINE`).
  - Preserve Rust `#[derive(...)]` attributes on rendered structs/enums so agents never open source files just to confirm `Default`/`Clone`/`PartialEq`/`Eq`/`Debug`.
  - Fix Go `c80 shape`: resolve multi-package types (`Options`, `Item`, `Iterator`) cleanly with `ambiguous-symbol` + `--file` package/file preference, resolve `pkg.Type` qualified queries (`table.Options`, `table.Table`) instead of emitting empty bodies, prioritize exported methods and struct fields over unexported helpers, and include Go `const` enum variants for named scalar types (`CompressionType`, `ChecksumVerificationMode`).
  - Fix TypeScript literal-union / non-object type aliases (`DropCause`) so `c80 shape` prints the union RHS instead of `String.prototype` methods.
  - Honor `--file <path>` as a disambiguator on `ambiguous-symbol` across all languages when one candidate matches the named file (or its crate/package).
  - Support multi-symbol batch queries (`c80 shape TypeA TypeB ...`) returning per-symbol sections/results without aborting the batch on a single `not-found`.
- **Phase 2 (Headless Call Hierarchy & `c80 callers` — Implemented):**
  - Add `prepareCallHierarchy` and `incomingCalls` to `RaLspExtractor`, `GoLspExtractor`, `PyLspExtractor`, and `TsLsExtractor` (checking `initialize` `callHierarchyProvider` capability on stdio servers).
  - Lift `reachResolver.ts` (~60 lines) out of `src/vscode/criticizeReachResolver.ts` (zero edits to `src/vscode/*`).
  - Generalize `orderSurfaceByRelevance` (`src/core/surfaceRelevance.ts`) header matching across TS, Go, Python, and C#.
  - Ship `c80 callers <file::fn> [--usages] [--reach] [--json]`: direct callers, epistemic blast count (`criticizeBlast.ts`), **workspace-only** usage windows (`usageWindows.ts` with mandatory workspace URI filter), and opt-in callee contracts (`reachResolver.ts`).
- **Phase 3 (Real-Repo Dogfooding & Skill Template — Implemented; Re-Benchmark Pending):**
  - Live fixture suites across Rust, Go, TypeScript, and Python; real-repo dogfooding verification against `column-80` (`DropCause`, batch `shape`, `c80 callers` on core functions), `arrow-rs-object-store` (`PutOptions` derives, `Error` `--file` disambiguation, `Attributes::insert` callers), and `badger` (`Options`, `table.Options`, `WriteBatch`, `Entry`, `Item`, `CompressionType`, `OpenTable` callers).
  - Published updated drop-in skill template + mandatory 2-line `AGENTS.md` pointer at [docs/c80-cli/SKILL-template.md](c80-cli/SKILL-template.md).
  - Pending follow-up: `agy-h2-rule` Go re-benchmark run to measure the post-fix Go token delta empirically (not yet run).

**Exit bar:** Zero `vscode` imports in CLI bundles; zero edits to `src/vscode/*` or `test/blind*.test.cjs`; all 6 audited `c80 shape` defects pinned by blind oracles; `c80 callers` passes live on Rust, Go, TypeScript, and Python with `provenZero` strictly honest (never `true` after any failed request or hit bound) and workspace-only URI filtering enforced on `--usages`.

---

## Session 3 (`v0.2.0`): Navigation Verbs (`outline`, `body`, `pack`) & 48-Run Benchmark — **DONE**

Goal file: `session-v83/goal.md`. Benchmark report: `session-v83/bench/report-v02.md`. Shipped on `main` (`0713485`) after standalone `@utilitydelta/c80` npm CI/CD (`c80-v0.1.0`, `d49f41e`).

- Added `c80 outline <file...>` (file structural skeleton with `--exported`, `--depth`, `--budget`, multi-file batching), `c80 body <target...>` (surgical 1-based symbol extraction across callables and non-callables with `--no-doc`, `--max-lines`, multi-file/multi-language batching), and `c80 pack <target>` (one-shot budgeted working set: `body` + mined `shapes` + `reach` + `callers`).
- Lifted `c80 shape` default budget to `4000` tokens for frontier coding agents.
- **48-run controlled benchmark** (`24` Arm A Control vs `24` Arm C `c80 v0.2.0`, 12 tasks across `arrow-rs-object-store`, `badger`, `column-80`, and `celeriant-db-v8-lead`): `24/24` pass, **-23.5% median input tokens**, **-72.7% read lines**, **-21.7% steps**, **-18.2% peak context**, and **-17.8% wall time**.
- Surfaced four concrete defects explicitly deferred into Session 4B (`v0.3.0`): `outline` overflowing the 10 KB shell cap on 9/16 calls, Rust `#[cfg(...)]` multi-arm `body` refusals and `shape` duplicates, high-test-fan-in callers hitting `N_MAX = 500` and flooding `pack`, and prompt/UX friction (`SKILL.md` read rate `2/24`, confirmation greps after clean `callers`, sequential `body` turns, absolute `shape` text headers).

---

## Session 4A: Standalone C# Roslyn LSP Navigation — **DONE**

Goal file: `session-v84/goal.md`. Shipped on `main` (`173374d`).

- Wired standalone **C# Roslyn** LSP navigation across every CLI verb: `shape`, `outline`, `body`, `callers`, `pack`, `verify --remediate`, `warm`, `status`, and `stop` with zero `vscode` module imports (AST-enforced in `scripts/stage-cli-pkg.mjs`).
- Added cross-platform offline Roslyn and `dotnet` discovery (`src/cli/roslynDiscovery.ts`): `C80_ROSLYN_BIN` / `C80_ROSLYN_DLL` -> `roslyn-language-server` on `PATH` or `~/.dotnet/tools` -> VS Code / Cursor / Antigravity `ms-dotnettools.csharp-*` `.roslyn/` sorted by numeric semver descending -> honest `"toolchain-missing"` refusal (zero runtime network calls).
- Added `.slnx` / `.sln` / standalone `.csproj` workspace loading, `DiskSync` manifest tracking, unrestored NuGet (`obj/project.assets.json`) detection, C# overload/generic/partial/enum/nested-type support, and conservative C# `provenZero: false` honesty (because Roslyn splits interface vs concrete call-hierarchy dispatch).

---

## Session 4B (`v0.3.0`): Release Polish, Benchmark Fixes, 30-Min Idle Timeout, Docs & `c80 stats` - **DONE**

Goal file: `session-v85/goal.md`. Benchmark report: `session-v85/bench/report-v03.md`. Shipped on `main` (`f408711`, tag `c80-v0.3.0`, `@utilitydelta/c80@0.3.0`).

- **Shell-safe `c80 outline`:** lowered default `--budget` to `2000` tokens (`~8 KB`) across single-file and multi-file batches with deterministic progressive compaction (`docs-trimmed` -> `docs-omitted` -> `depth-collapsed` -> `truncated`) and honest `compaction` metadata/footer, while keeping `--budget 0` unlimited and never silently mutating explicit `--budget` or `--depth`.
- **Rust `#[cfg(...)]` multi-arm `c80 body` & `c80 shape` polish:** multi-arm `#[cfg(...)]` Rust declarations sharing the exact `qualifiedName` emit all arms in `variants[]` with non-contiguous real 1-based line numbers instead of refusing `ambiguous-symbol`; `shape` deduplicates identical Rust method lines and prints workspace-relative paths in text headers (keeping canonical absolute `definedIn` in `--json`).
- **Production-first `c80 callers` & `c80 pack` + `--no-tests`:** sorts workspace production callers ahead of test callers, raises the CLI direct-caller admission cap to `5000` before slicing, adds `--no-tests` to `callers` and `pack` with strict `provenZero: false` honesty whenever test callers were excluded, and tightens `pack` defaults to `--budget 2000` and `--max-callers 15`.
- **30-min daemon idle timeout:** raised `c80d` `DEFAULT_IDLE_MS` from `900_000` ms to `1_800_000` ms (30 min, overridable via `C80_IDLE_MS`, exposed as `idleMs` in `c80 status --json`).
- **Local in-memory session stats (`c80 stats`):** bounded in-memory ring buffer (`50_000` events) + exact monotonic counters inside `c80d` (zero disk writes, zero telemetry, non-spawning), with per-client actor attribution across main agent and subagents, `--actor`, `--since`, `--recent`, and atomic `--reset`.
- **Targeted 5-task re-benchmark (`report-v03.md`, `n=10` across `CEL-3`, `GO-1`, `GO-3`, `TS-1`, `TS-2`):** `10/10` pass rate, `0/8` `outline` >10 KB shell truncations (max `7,614 B` vs `56%` in `v0.2.0`), `0` Rust `#[cfg]` `body` errors (`BatchLimits::largest_charge` succeeded in `1,140 B`), `0/2` post-`callers` confirmation greps on `GO-3` (`-34.9%` input tokens vs `v0.2.0`, `0L` read), mean input tokens `-6.6%` vs `v0.2.0` (`-1.4%` vs Control), and `48/48` live calls accurately captured by `c80 stats`.

---

## Session 4C (`v0.4.0`): Direct-to-Edit Confidence - **DONE**

Goal file: `session-v87/goal.md`. Benchmark report: `session-v87/bench/report-v04.md`. Shipped on `main` (`9a128eb`, tag `c80-v0.4.0`, `@utilitydelta/c80@0.4.0`). Driven by `celeriant-db-v8-lead` refactoring dogfooding (`session-v114`, 694 turns), where `c80 v0.3.0` hit a `66.0%` decision-without-grep rate but only `4.3%` direct-to-edit confidence because agents issued narrow follow-up reads to recover disk indentation, surrounding context/imports, and struct-field references.

- **Verbatim disk-indented `--usages` & `--context <n>` (`src/cli/verbatimWindows.ts`):** `c80 callers --usages` and `c80 pack --usages` preserve exact on-disk indentation (zero dedenting) with configurable `--context <n>` (`0..20`, default `2`; refused without `--usages` on `callers`), ready for direct exact-whitespace `edit_file` pasting.
- **`c80 body` & `c80 pack` `--context <n>`, `--raw`, and `--with-imports` (`src/cli/importsSlice.ts`):** opt-in bounded surrounding lines (`--context <n>`, default `0`, expanding each Rust `#[cfg]` arm independently with `symbolStartLine`/`symbolEndLine`), `--raw` unnumbered verbatim output on `body`, and pure zero-LSP top-of-file import/`use` extraction (`--with-imports`, packed in priority order `body` -> `imports` -> `shapes` -> `reach` -> `callers` -> `usages`).
- **Workspace symbol and field references (`c80 refs`):** resolves struct fields, enum variants, constants/statics, types, and callables across Rust, Go, TypeScript/JS, Python, and C# (Roslyn) with identifier-token anchoring, workspace-only filtering, production-first ordering, `--no-tests`, verbatim disk-indented windows (`--context 1`), shell-safe defaults (`--budget 2000`, `--max-refs 25`), strict `provenZero` honesty (C# Roslyn conservatively `false`), and `c80 stats` recording.
- **Controlled `v0.3.0` vs `v0.4.0` benchmark (`session-v87/bench/report-v04.md`, `12` runs across `CEL-REF-1`, `RS-3`, `GO-REF-1`):** **`-27.6%` mean / `-34.9%` median total input tokens**, **`-37.0%` raw read lines**, **`65.0%`** output-aware direct-to-edit confidence (`0/20` live daemon errors), and **`GO-REF-1` `85.7%` output-aware direct-to-edit / `-48.6%` total input tokens / `-92.6%` read lines** (editing 6 files straight from `c80 refs` with zero reads). Held-out pass rate landed at `5/6` (`83.3%`): `CEL-REF-1-v04-r2` missed an inactive Cargo feature call site (`#[cfg(feature = "plant-f4i-copied-unreplicated")]` at `sequencer.rs:1105`) and `RS-3` stayed `0/4` direct-to-edit due to multi-line call clipping in `--usages --context 2` - both directly motivating Session 4D (`v0.5.0`).

---

## Session 4D (`v0.5.0`): Production Hardening - **DONE**

Goal file: `session-v88/goal.md`. Benchmark report: `session-v88/bench/report-v05.md`. Driven by 761 live production `c80` calls (`session-v115` `c80-friction.tsv`) plus the two empirical failure modes exposed in `session-v87/bench/report-v04.md`.

- **Inactive Rust `#[cfg(feature)]` honesty (`src/cli/rustFeatures.ts`):** parses Cargo `[features]` tables without forcing conflicting `--all-features`, runs a bounded lexical scan over inactive `#[cfg(feature = "...")]` / `#[cfg_attr(...)]` blocks, surfaces hits in `inactiveCfgCandidates[]` (with verbatim windows under `--usages` / `refs`), text output, and `meta.warnings[]`, and forces `provenZero: false` whenever inactive candidates exist or the target itself is feature-gated.
- **Uniform CLI parity & resolution fixes:** adds `--root <dir>` to `shape` and `verify` (every workspace-scoped verb), short `--lang` aliases (`rs`/`ts`/`js`/`py`/`cs`), `shape --budget 0` unlimited, batched `callers <target...>` and `refs <target...>`, warning-only `pack --no-tests --no-callers`, top-level bare-name parity in `resolveCallableTarget`, sibling one-line `body` boundary safety, and carryover fixes (`P2c-F1`, `P2c-F2`).
- **Barrel `outline` & `body` coverage:** preserves Rust `pub use` / `pub(crate) use` / `pub(super) use` and TS/JS `export ... from` barrel re-exports in `c80 outline` (`kind: "reexport"`, `exported: true`); adds `c80 body` import-line extraction (`kind: "import"`), Rust `pub use` re-export resolution (`reexportedFrom`), and Rust macro-declared struct fallback (`monotonic_seq!`, `define_id!`).
- **`c80 shape` deduplication, visibility & cross-module inherent `impl`s:** shares transitive deduplication across multi-type batches (`// <TypeName> (shown above)`), applies a shell-safe `2200`-token default batch budget (`< 10 KB`), preserves Rust method visibility (`pub`/`pub(crate)`/`pub(super)`/private) and `#[cfg(...)]` attributes, and merges same-crate cross-module inherent `impl` methods (`// in <relPath>`).
- **Multi-line verbatim windows & `body --budget`:** `verbatimWindows.ts` auto-extends `endLine` by up to `+8` extra lines on unclosed `(` or `{` while keeping exact disk indentation; `c80 body --budget <tokens>` (default `0` unlimited) caps multi-symbol batches cleanly; packaged as `@utilitydelta/c80@0.5.0` (exact 7 tarball entries, zero `vscode` imports).
- **Controlled `v0.4.0` vs `v0.5.0` benchmark (`session-v88/bench/report-v05.md`, `12` runs across `CEL-REF-1`, `RS-3`, `CEL-BARREL-1`):** **`6/6` (`100%`) held-out pass rate** (vs `5/6` in `v0.4.0`, closing `CEL-REF-1`'s `plant-f4i-copied-unreplicated` failure with `-62.5%` read lines), **`-10.4%` mean / `-11.4%` median total input tokens**, **`-46.1%` raw read lines**, **`-50%` `>10 KB` shell-truncated calls** (`21,769 B` → `6,841 B` `-68.6%` on 7-type batched `shape`), and `RS-3` achieving **`0` `read_file` calls / `0L` read** on `r2` (`-67.3%` mean `RS-3` read lines, `1/4` strict direct-to-edit vs `0/4` in `v0.4.0`, with `0/4` symmetric output-aware due to a turn-4 confirmation `grep`).

---

## Session 4E (`v0.6.0`): Zero-Filepath Discovery, Filtered Outlines & Shell-Safe Budgeting - **DONE**

Goal file: `session-v91/goal.md`. Benchmark report: `session-v91/bench/report-v06.md`. Driven by three empirical datasets (`session-v90-backend-pr-bench`, `session-v89-competitor-bench`, and live `celeriant-db-bots` `session-v115`/`v116` dogfooding) showing 81% to 84% of agent greps are zero-filepath symbol lookups alongside repeated `>10 KB` shell truncations and avoidable declaration reads.

- **Batched zero-filepath discovery (`c80 find <query...>`) & bare-symbol targets (`src/cli/findCore.ts`, `commands/find.ts`, `addressing.ts`):** queries `workspace/symbol` (and TypeScript `getNavigateToItems`) across Rust, Go, TypeScript/JS, Python (`PyLspExtractor.workspaceSymbols`), and C# (Roslyn) with workspace-only filtering, deterministic ranking, `--kind`/`--file`/`--lang` filters, concise single-line signatures, copy-pasteable `<relPath>::<qualifiedName>` targets, `2000`-token (`< 9.5 KB`) default budget, and `c80 stats` recording. `c80 body`, `c80 callers`, and `c80 refs` accept bare-symbol targets with optional `--lang`, resolving unique workspace matches seamlessly and refusing collisions strictly with `ambiguous-symbol`.
- **Filtered & directory outlines (`src/cli/outlineCore.ts`, `commands/outline.ts`):** adds `--match <regex>` (case-insensitive, filtering nested `impl`/`class` children before `--budget` compaction while retaining enclosing containers) and `--kind <kinds>` filters, plus recursive directory mode (`c80 outline <dir...>`) with production-first sorting, `60`-file cap, default `--exported --depth 1`, and grouped compact summaries inside the shared `2000`-token shell-safe budget.
- **Shell-safe budgeting & truncation fixes (`packCore.ts`, `bodyCore.ts`, `shapeCore.ts`, `commands/{body,shape}.ts`):** `c80 pack --usages` reserves a protected `callers` + `usages` budget ahead of `shapes` and enforces a `9,500 B` serialized ceiling (`--budget <= 4000`); batched `c80 body --with-imports` deduplicates imports per canonical file (`importsDeduped: true` / `// imports for <relPath> shown above`); and single-type `DEFAULT_SHAPE_BUDGET` (with root-declaration/field priority) and `DEFAULT_BODY_BUDGET` both default to `2200` tokens (`< 9.5 KB`, preserving `--budget 0` unlimited).
- **Declaration window in `c80 refs` (`src/cli/refsCore.ts`, `commands/refs.ts`):** emits verbatim disk-indented `definitionWindow` (`--- definition (<relPath>:<s-e>) ---`) by default (opt-out via `--no-def`) for zero-read field/constant renames while keeping `refs[]`, `totalWorkspaceRefs`, `shownRefs`, and `provenZero` strictly excluding the declaration.
- **Packaging & controlled `v0.5.0` vs `v0.6.0` vs Control benchmark (`session-v91/bench/report-v06.md`, `36` runs across `TS-DISC-1`, `CEL-REF-1`, `GO-REF-1`, `RS-1`, `RUST-TRUNC`, `CS-GRPC-SHUTDOWN`):** packaged as `@utilitydelta/c80@0.6.0` (exact 7 tarball entries, zero `vscode` imports); **`12/12` (`100%`) adoption** (including **`2/2` C# adoption** on `CS-GRPC-SHUTDOWN` vs `1/2` in `v0.5.0`), **`0/69` `>10 KB` shell truncations** (vs `2/27` in `v0.5.0`) with error rate dropping from `18.5%` (`5/27`) to `7.2%` (`5/69`), **`-70%` shell greps vs `v0.5.0` / `-78%` vs Control** (`14` vs `47` / `64`), **`0L` code reads on both `GO-REF-1` reps** (vs `21L` `v0.5.0` / `367L` Control), and **`-9.2%` geometric-mean fresh input tokens vs Control / `-1.6%` vs `v0.5.0`** (`-9.5%` vs Control / `-4.3%` vs `v0.5.0` on the 4 `v89` gap tasks). The sole `v0.6.0`-specific grading failure (`TS-DISC-1-v06-r1`, where `c80 find` without `--lang` crawled `test/fixtures/*/Cargo.toml` and wrote `Cargo.lock`/`target/`) was subsequently fixed in `P3-F1` by excluding `fixtures`, `__fixtures__`, and `testdata` from downward workspace auto-discovery (`SKIP_DIRS`) and verified in an independent 2-rep post-fix check (`summary-v06-postfix.json`: `2/2` pass, `0` greps, `0` errors, `0` truncations, `test/` untouched, including bare `c80 callers collectUsageWindows --usages --no-tests` without `--lang` in `142 ms`).

---

## Session 4F (`v0.7.0`): Rust `impl` Addressing, Line-Centered Body Slicing, Wrapper-Macro Visibility & Barrel Parity - **DONE**

Goal file: `session-v92/goal.md`. Driven by three overnight dogfooding datasets (`celeriant-net-bots` `v2`/`v3`, `celeriant-db-bots` `v116`, and `column-80` `session-v91` carryovers `P3c-F1`/`P3c-F2`) across 2,300+ live `c80` calls.

- **Rust `impl`-block addressing & generic tolerance (`src/cli/addressing.ts`, `bodyCore.ts`, `c80d.ts`):** adds 4-tier normalized Rust `impl` header matching (`"<file>::impl Type"`, `"<file>::impl<'a> Type<'a>"`, `"<file>::impl Trait for Type"`, `"<file>::Trait for Type"`, module-scoped `mod::impl ...`, bare workspace `"impl Type"` / `"Trait for Type"` with `--lang rs`, and `<file>:<impl-line>`), Rust non-`impl` generic type-name tolerance (`ResponseHead<'a>`), and same-file `relatedImpls` hints on struct/enum `body` results while keeping bare `<file>::Type` returning the struct/enum and refusing duplicate `impl` blocks honestly.
- **Line-centered slicing for `c80 body <file>:<line>` (`src/cli/bodyCore.ts`, `commands/body.ts`):** when `<file>:<line>` truncates under `--budget` or `--max-lines` and top-down slicing would drop `:line`, centers a contiguous disk-line window around `:line` (`startLine <= anchoredLine <= endLine`), preserves exact disk line numbers and verbatim `--raw` output, prints a 1-line omitted-above preamble, and enforces the `<= 9,500 B` shell-safe ceiling.
- **Rust wrapper-macro visibility & declarative-macro fallback (`src/cli/rustMacros.ts`, `outlineCore.ts`, `addressing.ts`, `bodyCore.ts`):** lexically scans top-level, `mod`-level, and inside-`impl` brace wrapper macros (`cfg_*! { ... }`, `cfg_net!`, `cfg_not_wasip1!`) into `outline` and `body` with strict LSP-wins deduplication, `macro_rules!` exclusion, and inherent `impl` `--exported` propagation; adds `<file>:<line>` declarative-macro invocation extraction (`kind: "macro"`) and same-file `macro_rules!` `Type::method` fallback (`macroGenerated`, refusing honestly when absent).
- **Kind-tagged `ambiguous-symbol` candidates (`src/cli/addressing.ts`, `c80d.ts`, `commands/{body,refs,callers,shape}.ts`):** adds `kind?: OutlineSymbolKind` to `AmbiguousCandidate`, renders `<file>:<line> [kind] (<label>)` (e.g. `[field]` vs `[method]`, `[impl]`), and appends `; re-run with <file>:<line>` on same-file label collisions.
- **Rust `pub use` barrel parity in `c80 refs` & `c80 callers` (`src/cli/rustReexports.ts`, `refsCore.ts`, `callersCore.ts`):** extracts shared bounded multi-hop `pub use` barrel resolution (`reexportedFrom`, target `ensureOpen` sync, direct/grouped/aliased/module/associated-member hops) while preserving `definitionWindow`, `provenZero`, `inactiveCfgCandidates`, and workspace-only filtering.
- **Daemon version-mismatch auto-restart & `session-v91` carryovers (`src/cli/daemonClient.ts`, `c80d.ts`, `commands/body.ts`, `projectPool.ts`):** exposes `version` in `c80d` `ping`/`status` (`c80 status --json` `result.version`) and auto-restarts stale/version-mismatched daemons inside `ensureDaemon` while keeping `status`/`stats`/`stop` strictly non-spawning; closes `P3c-F1` (mixed `body` batch import dedupe + `okIndices` byte simulation before `ambiguousSummaryMaxBytes`) and `P3c-F2` (case-insensitive `SKIP_DIRS` in `projectPool.ts`); packages `@utilitydelta/c80@0.7.0` (exact 7 tarball entries, zero `vscode` imports).

---

## Session 4G (`v0.7.1`): Epistemic Honesty, Multi-Workspace Hygiene & Trait-Dispatch Disambiguation - **DONE**

Goal file: `session-v93/goal.md`. Driven by overnight/morning dogfooding across `celeriant-db-bots` (`session-v117`, 20 friction rows across ~15 runs) and `celeriant-net-bots` (`session-v4`, 263 calls / 27 subagents; `session-v5`, 6 friction rows), plus the 3 narrow `session-v92` Loop-3 carryovers (`P3c-F1`–`P3c-F3`).

- **Zero-mutation, bounded multi-workspace Rust discovery (`src/cli/projectPool.ts`, `src/cli/roslynDiscovery.ts`, `src/cli/c80d.ts`):**
  - Added `spikes`, `scratch`, and `sessions` (case-insensitive) to `SKIP_DIRS` / `CS_SKIP_DIRS` so downward auto-discovery stops crawling throwaway spikes.
  - Switched `languagesAtRoot` downward discovery to deterministic BFS with tiered priority capped at `MAX_AUTO_RUST_ROOTS = 4`, skipping lockless nested crates without an existing `Cargo.lock`, and wired `rustAnalyzerInitOptionsFor` to pass `--locked` whenever `Cargo.lock` exists or the crate is a standalone lockless crate so `c80` never creates or mutates `Cargo.lock`.
  - Added `preferWorkspaceScopeCandidates` (`src/cli/addressing.ts`) and wired `--root` workspace candidate preference into Rust and Go `c80 shape` ambiguity resolution ahead of external out-of-root path dependencies (bypassed when `--file` explicitly targets an external path).
- **Closed two false `provenZero: true` epistemic-honesty leaks (`src/cli/callersCore.ts`, `src/cli/refsCore.ts`, `src/cli/rustFeatures.ts`):**
  - **Rust trait-impl dispatch (`rust-trait-impl-dispatch`):** `c80 callers` and `c80 refs` now force `provenZero: false` when 0 direct callers/refs exist on a method inside `impl Trait for Type`, naming the trait and advising the trait-level query while preserving `provenZero: true` for inherent `impl Type` methods and `trait Trait` declarations.
  - **Detached / non-Cargo-member / unlinked Rust files (`rust-detached-file`):** combines pure-Node Cargo workspace membership checking (`checkRustFileCargoMembership`) with live `rust-analyzer` semantic linkage verification (`verifyRustLinked`) so `.rs` files outside loaded workspace members or unlinked from the `mod` graph emit `provenZero: false` with `rust-detached-file:` (preserving `definitionWindow` in `refs`) instead of falsely proving zero callers/refs.
- **Rust trait declaration vs `impl Trait for Type` method disambiguation (`src/cli/addressing.ts`, `src/cli/commands/{callers,refs}.ts`, `src/cli/c80d.ts`):**
  - `<file>::TraitName::method` prioritizes `trait TraitName`'s own declaration ahead of same-file `impl TraitName for Type` blocks across `callers`, `refs`, `body`, and `pack`, while `parseRustTraitImplMemberSpec` enables `<file>::Trait for Type::method` and `<file>::impl Trait for Type::method` across all four verbs (plus bare `--lang rs` queries in `callers`, `refs`, and `body`).
- **CLI parity, `session-v92` carryovers & packaging (`v0.7.1`):**
  - Added `--budget <tokens>` (default `2000` / `<= 9,500 B` shell-safe ceiling; `0` = unlimited) to `c80 callers` across single-target and batch modes (`applyCallersBudget`, `applyBatchCallersBudget`).
  - Closed `session-v92` Loop-3 carryovers `P3c-F1`–`P3c-F3` (`test/c80-v92-p3c-adv.test.cjs` promoted and passing).
  - Updated `SKILL-template.md`, `SKILL_MARKDOWN`, `.claude`/`.agents` skills, and `docs/c80-cli/README.md` (including the `c80 body <file>:<line> --max-lines 40` match-arm/handler tip) and packaged `@utilitydelta/c80@0.7.1` (exact 7 tarball entries, zero `vscode` code refs).

### Explicitly Not a Good Fit for `c80` (Do Not Build)

Keep `c80` focused on compiler-backed semantic queries and refuse scope creep on patterns better served by native tools:

- **Arbitrary match-arm selectors or generic line-range slicing:** `v0.7.0`'s `c80 body <file>:<line> --max-lines <n>` already centers cleanly inside long handlers/tests; when an agent already knows exact lines for a short fixture block, `sed -n` / `Read` is fine—do not turn `c80` into a `sed` clone or invent brittle AST-arm syntax.
- **Non-symbol text searches:** comment words, `cfg!(feature)` string literals, doc prose, assignment patterns, and const literal pins belong to `rg`/`grep` (`v117` rows 4, 10, 15, 17).
- **Runtime reachability / state-space search:** finding a test rig that reaches a runtime state (`v117` row 19) belongs to probes/tests, not static LSP.
- **Untracked `git archive` scratch trees & runtime-generated `Cargo.toml` harnesses:** `c80` requires real project manifests; one-off scratch archives (`v117` row 20) are faster read directly than cold-indexed.
- **Private `use` imports in `c80 outline`:** `outline` stays compact (`v5` row 6); use `c80 body --with-imports` when imports are needed.
- **Persistent on-disk `c80 stats`:** `c80 stats` stays strictly in-memory (`ARCHITECTURE.md` zero-disk-writes invariant; harnesses snapshot `c80 stats --reset --json` per phase).
- **Cross-struct fuzzy field guessing:** `c80 refs` already resolves Rust enum-variant struct fields via `<file>::Enum::Variant::field` (verified live on `PeerState::Follower::proven` in `10 ms`; `v117` row 16 queried the wrong container `ReplicationLane::proven`).

---

## Session 4H (`v0.7.2`): Sandbox Resilience, `--root` Validation, Budget-Footer Hygiene, File-Header Body, Rust `find` Completeness, `--actor` & Ergonomic Parity - **DONE**

Goal file: `session-v94/goal.md`. Driven by production evaluation across 231 agent transcripts (`3,613` `c80` invocations, `46` `c80-stats/*.json` snapshots, `8` `c80-friction.tsv` logs, and `206` `# c80-miss:` annotations across `celeriant-db-bots`, `celeriant-net-bots`, and `glommio-lab`).

- **Sandbox PID-namespace lock resilience & bounded 1-shot disconnect retry (`src/cli/daemonClient.ts`, `src/cli/c80d.ts`, `src/cli/commands/*.ts`):** records Linux PID namespace (`ns`) inside `c80d` and restart lock directories via `currentPidNamespace()` / `isLockOwnerAlive()`, replaces 10 s cross-namespace lock stalls with bounded `CROSS_NS_SOCKET_WAIT_MS` (`1,500 ms`) socket probing before evicting dead cross-namespace locks, wires `requestWithRetry` (at most 1 retry, strictly for pre-reply transient disconnects — never RPC errors or timeouts, with the unsandboxed `c80 warm --root <dir>` recovery hint on double disconnect), and keeps `status`, `stats`, and `stop` strictly non-spawning.
- **Upfront `--root <dir>` directory validation & `--actor <id>` on all 9 recorded commands (`src/cli/paths.ts`, `src/cli/c80.ts`, `src/cli/statsCore.ts`):** validates explicit `--root <dir>` via `validateExplicitRoot` before target resolution or daemon startup (exit `2` `not-found` with exact missing/non-directory diagnostic while keeping `status`/`stats`/`stop` tolerant of cleaned-up roots); accepts `--actor <id>` on `find`, `outline`, `body`, `pack`, `shape`, `callers`, `refs`, `verify`, and `warm` with precedence `--actor` > `C80_AGENT_ID` > harness session env vars > `local` so agents never need shell env-var prefixes that break prefix-match auto-approval.
- **Budget-footer hygiene & file-header `body <file>:1` (`src/cli/{body,outline,shape,callers,refs,find}Core.ts`, `src/cli/importsSlice.ts`, `src/cli/commands/*.ts`):** replaces `--budget 0` coaching in every default-budget truncation/compaction/omission text footer with shell-safe narrowing guidance (`--max-lines 80`, `--match`, `--kind`, `--no-tests`, smaller batches) while keeping `--budget 0` intact as an explicit escape hatch; adds `extractFileHeaderSlice` (`kind: "header"`, `symbol: "<header>"`) across Rust, TS/JS, Go, Python, and C# plus honest non-`ENOENT` filesystem error surfacing (`EACCES`, `EMFILE`, `EIO`) in `bodyCore.ts`.
- **Rust `find` completeness & CLI ergonomic parity (`src/cli/addressing.ts`, `src/cli/c80d.ts`, `src/cli/outlineCore.ts`, `src/cli/commands/{verify,shape}.ts`):** appends `#` (`all_symbols`) on Rust `c80 find` workspace-symbol queries (preventing default `only_types` fuzzy type shadowing of `impl` methods while leaving `c80 shape` untouched), classifies Rust `macro_rules!` as `kind: "macro"`, adds deduplicated fail-closed multi-file `c80 verify <file...>` (`BatchVerifyResult`), adds `c80 shape <file>::<Type>` inline targets & `--file <dir>` directory scoping, adds `hasInactiveRustCfgItems` (`inactiveCfgHint: true` + warning + `(0 active symbols; file contains inactive #[cfg(...)] items)`) for empty Rust `outline` files, and packages `@utilitydelta/c80@0.7.2` (exact 7 tarball entries, zero `vscode` code refs).

---

## Session 4I (Deferred): Thin `c80 mcp`, Harness Hooks & Optional `c80 tests`

- **Thin `c80 mcp` adapter (`src/cli/mcp.ts`):** Stdio JSON-RPC 2.0 server forwarding over the shared `c80d` socket (never spawns its own LSPs), targeting OpenCode and smaller local models where the Early Gate benchmark showed MCP beats bash CLI (`-49%` double-reads, `-35%` tokens).
- **Harness hooks:** Optional `--no-wait` `PostToolUse` hook alongside the shipped `c80 skill --install` + 2-line `AGENTS.md` pointer workflow.
- **Optional `c80 tests <file::fn>` (`failureDigest`):** Deferred based on benchmark evidence; include only if real dogfooding surfaces pain with verbose test output that repo-native runners do not solve.

---

## Session 5: High-Leverage Crossovers (Human-Selected)

Pick the top 1-2 slices based on what hurts most during Sessions 1-4 dogfooding. Every slice rides the existing `c80d` socket and ships behind its own independent `goal.md`:

- **5A. VS Code warm-LSP loopback bridge + `c80 context`:** Opt-in read-only loopback socket in Column 80 sharing live editor LSPs (zero duplicate RAM, unsaved buffers, Pylance) and pinned `ContextBlockStore` ranges with terminal agents.
- **5B. Reverse delegation (`c80 implement <file::fn>`) + surgical scope fence (`span.ts`, `scaffoldKeep.ts`):** Frontier agent drafts signatures, docs, and `// step` sketches; local Ollama 30B implements leaf bodies behind 2-round compiler-directed repair and strict byte-boundary checks.
- **5C. Offline codebase-grounded voice dictation (`c80 dictate`):** `column80-capture` + `whisper-server` + `spokenName.ts` + `tightenRatify.ts` piping symbol-verified prompts into terminal agents.
- **5D. AI PR-reviewer truth pack (`c80 pr-pack main..HEAD`) + doc drift lint (`c80 docs check`):** `criticizeReach` + `criticizeBlast` + `provenZero` test-gap report + `tightenRatify`/`tightenFlags` over PR diffs.
