# `c80` CLI & MCP Roadmap (5 Sessions)

This roadmap breaks [agent-cli-mcp-plan.md](agent-cli-mcp-plan.md) into bounded autonomous `/implementation-loop` sessions with explicit exit bars and empirical stop gates.

Concept and evidence live in [agent-cli-mcp.md](agent-cli-mcp.md). Technical architecture and invariants live in [agent-cli-mcp-plan.md](agent-cli-mcp-plan.md). Published empirical falsification data lives in [cli-benchmark-results.md](cli-benchmark-results.md). Agent skill template: [c80-cli/SKILL-template.md](c80-cli/SKILL-template.md). Draft launch post: [c80-cli/release-post.md](c80-cli/release-post.md).

## Session Overview

| Session | Focus | Goal file | Status |
|---|---|---|---|
| **1** | Pure-Node build, zero-LSP `verify`, `c80d` daemon + `diskSync` + `tsWorker`, `shape`, per-file `verify --remediate` | [docs/c80-cli/01-daemon-verify-shape/goal.md](c80-cli/01-daemon-verify-shape/goal.md) | **Done** (`a26668c`, `e608148`) |
| **3 (Early Gate)** | Multi-arm falsification benchmark across Rust, Go, and TypeScript (`qwen3-coder:30b`/OpenCode 65 runs + `gemini-4-hydrogen-medium`/AGY 44 runs + `neon` dogfooding) | [docs/cli-benchmark-results.md](cli-benchmark-results.md) | **Done — Conditional-Go** |
| **2** | **`c80 shape` hardening** (zero confirmation reads: `file:line`, Rust `#[derive]`, Go fixes, TS literal unions, `--file` disambiguation, batch mode) + **headless call hierarchy & `c80 callers`** | `session-v82/goal.md` | **Done** (`21/21` real-repo pass; Go re-bench pending) |
| **4** | Release packaging (standalone npm package + tarball), standalone C# Roslyn (`c80 setup csharp`), thin `c80 mcp` (for OpenCode/local models), `AGENTS.md` + `SKILL.md` packs & hooks, optional `c80 tests` (`failureDigest`) | `docs/c80-cli/04-roslyn-mcp-hooks/goal.md` | **Ready** |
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

## Session 4: Release Packaging, Standalone C# Roslyn, Thin `c80 mcp`, Harness Packs & Optional `c80 tests`

- **Standalone CLI distribution:** Publish `c80` as its own clean npm package (staged from `dist/c80.cjs`, `dist/c80d.cjs`, `dist/tsWorker.cjs`, `SKILL.md`, and `pyright` dependency, decoupled from the VS Code extension's `package.json` and `v*` Marketplace release tags) plus a matching GitHub Release tarball.

- **Standalone Roslyn (`src/cli/roslynSetup.ts`):** `C80_ROSLYN_DLL` -> `~/.cache/c80/roslyn/<version>/Microsoft.CodeAnalysis.LanguageServer.dll` (ratified sha256-pinned `c80 setup csharp`) -> opportunistic VS Code C# extension fallback -> honest refusal. Multi-project `.sln`/`.slnx`/`.csproj` loader + C# `provenZero` / `unverifiedWarm` honesty gate (`dotnet/roslyn` #82865).
- **Thin `c80 mcp` adapter (`src/cli/mcp.ts`):** Stdio JSON-RPC 2.0 server forwarding over the shared `c80d` socket (never spawns its own LSPs), targeting OpenCode and smaller local models where Session 3 proved MCP beats bash CLI (`-49%` double-reads, `-35%` tokens).
- **Harness integration packs:** Tested `SKILL.md` + mandatory 2-line `AGENTS.md` pointer packs for AGY, Claude Code, Codex, and OpenCode, plus optional `--no-wait` `PostToolUse` hook.
- **Optional `c80 tests <file::fn>` (`failureDigest`):** Deferred from Session 2 based on Session 3 evidence; include only if real dogfooding surfaces pain with verbose test output that repo-native runners do not solve.

**Exit bar:** C# `shape`/`verify`/`callers` pass without VS Code installed; three concurrent `c80 mcp` clients share one warm `c80d`; hook smoke test runs under `--no-wait` without stalling an agent on cold start.

---

## Session 5: High-Leverage Crossovers (Human-Selected)

Pick the top 1-2 slices based on what hurts most during Sessions 1-4 dogfooding. Every slice rides the existing `c80d` socket and ships behind its own independent `goal.md`:

- **5A. VS Code warm-LSP loopback bridge + `c80 context`:** Opt-in read-only loopback socket in Column 80 sharing live editor LSPs (zero duplicate RAM, unsaved buffers, Pylance) and pinned `ContextBlockStore` ranges with terminal agents.
- **5B. Reverse delegation (`c80 implement <file::fn>`) + surgical scope fence (`span.ts`, `scaffoldKeep.ts`):** Frontier agent drafts signatures, docs, and `// step` sketches; local Ollama 30B implements leaf bodies behind 2-round compiler-directed repair and strict byte-boundary checks.
- **5C. Offline codebase-grounded voice dictation (`c80 dictate`):** `column80-capture` + `whisper-server` + `spokenName.ts` + `tightenRatify.ts` piping symbol-verified prompts into terminal agents.
- **5D. AI PR-reviewer truth pack (`c80 pr-pack main..HEAD`) + doc drift lint (`c80 docs check`):** `criticizeReach` + `criticizeBlast` + `provenZero` test-gap report + `tightenRatify`/`tightenFlags` over PR diffs.
