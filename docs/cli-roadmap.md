# `c80` CLI & MCP Roadmap (5 Sessions)

This roadmap breaks [agent-cli-mcp-plan.md](agent-cli-mcp-plan.md) into five autonomous `/implementation-loop` sessions. Each session has a bounded scope, an explicit exit bar, and hard stop gates so expensive or speculative work (standalone Roslyn, MCP, crossovers) only lands after the core CLI proves it beats grep and raw LSP on real coding-agent tasks.

Concept and evidence live in [agent-cli-mcp.md](agent-cli-mcp.md). Technical architecture and invariants live in [agent-cli-mcp-plan.md](agent-cli-mcp-plan.md).

## Session Overview

| Session | Focus | Goal file | Status |
|---|---|---|---|
| **1** | Pure-Node build, zero-LSP `verify`, `c80d` daemon + `diskSync` + `tsWorker`, `shape`, per-file `verify --remediate` | [docs/c80-cli/01-daemon-verify-shape/goal.md](c80-cli/01-daemon-verify-shape/goal.md) | Ready |
| **2** | Headless call hierarchy, `c80 callers` (blast + workspace-only usages + opt-in `--reach`), `c80 tests` (`failureDigest`) | `docs/c80-cli/02-callers-tests/goal.md` | Pending S1 |
| **3** | Three-arm falsification benchmark (`rg` vs. raw LSP vs. `c80`) across Rust, Go, and TypeScript (**Go/No-Go Gate**) | `docs/c80-cli/03-falsification-gate/goal.md` | Pending S2 |
| **4** | Standalone C# Roslyn (`c80 setup csharp`), thin 4-tool `c80 mcp`, `PostToolUse` hook + `SKILL.md` packs | `docs/c80-cli/04-roslyn-mcp-hooks/goal.md` | Gated on S3 |
| **5** | High-leverage crossovers (human picks 1-2 after dogfooding: VS Code bridge, `implement`, `dictate`, or `pr-pack`) | `docs/c80-cli/05-crossovers/goal.md` | Gated on S4 |

---

## Session 1: Build Foundation, `c80d` Daemon, `verify`, and `shape`

Goal file: [docs/c80-cli/01-daemon-verify-shape/goal.md](c80-cli/01-daemon-verify-shape/goal.md).

Delivers the complete VS-Code-free CLI runtime and proves the two highest-frequency primitives: compiler-verified checking and bounded cross-file type shapes.

- **Phase 1 (Zero-LSP foundation):** `tsconfig.cli.json` (excludes `@types/vscode`), `esbuild.cli.mjs`, `npm run build:cli`, `npm run typecheck:cli`, `.vscodeignore` hygiene, `CsOracle` per-run unique SARIF path, `CARGO_NET_OFFLINE=true`, `PyOracle` `workspaceFolders`, exported `invalidateCoverageCache`, and `c80 verify <file>` across all 5 `CompilerOracle`s.
- **Phase 2 (`c80d` daemon + `diskSync` + `tsWorker`):** Dedicated concurrency phase. Bounded `<100`-byte `0700` Unix socket path (macOS safe), atomic lockdir single-spawn, stale-socket connect probe after `SIGKILL`, RW-lock vs. per-project-root build lock, monorepo `(languageProjectRoot, languageId)` pooling, `TsLsExtractor` in `worker_threads` with solution-style `tsconfig.json` + `closeDocument`, `diskSync` (tracked-URI mtime checks + ignored-dir source watcher + `.git/HEAD` & `.git/index` watch + manifest invalidation), `pathToFileURL` Windows fix, `PyLspExtractor` 9s stub fix + startup `.py` open, `RaLspExtractor` `cargo.targetDir: true` + `whenReady` fallback, and operational commands (`c80 warm`, `c80 status`, `c80 stop`).
- **Phase 3 (`shape` + per-file `verify --remediate`):** `c80 shape <TypeName>` calling `resolveCrossFileShape` + `walkDataShape` + `importLineFor` directly (zero edits to `src/vscode/fnGen.ts`), per-file diagnostic filtering/grouping for `c80 verify <file> --remediate`, and live self-dogfooding smoke tests against `column-80` itself.

**Exit bar:** Zero `vscode` imports in CLI bundles; `npm run test:unit`, `npm run typecheck`, `npm run typecheck:cli`, and `npm run build:cli` green; 10-way parallel `c80` spawn yields exactly 1 `c80d` PID; disk edits and `git checkout` invalidate stale symbols within one query; `c80 verify` and `c80 shape` run cleanly against `column-80` on real TypeScript files.

---

## Session 2: Headless Call Hierarchy, `c80 callers`, and `c80 tests`

Delivers the caller-direction and surgical-testing half of the CLI across Rust, Go, TypeScript, and Python (leaving C# Roslyn for Session 4).

- Add `prepareCallHierarchy` and `incomingCalls` to `RaLspExtractor`, `GoLspExtractor`, `PyLspExtractor`, and `TsLsExtractor` (checking `initialize` `callHierarchyProvider` capability on stdio servers).
- Lift `reachResolver.ts` (~60 lines) out of `src/vscode/criticizeReachResolver.ts`.
- Generalize `orderSurfaceByRelevance` (`src/core/surfaceRelevance.ts`) header matching so relevance ordering works across TS, Go, Python, and C#, not just Rust.
- Ship `c80 callers <file::fn> [--usages] [--reach]`: direct callers, epistemic blast count (`criticizeBlast.ts`), **workspace-only** usage windows (`usageWindows.ts` with mandatory workspace URI filter), and opt-in callee contracts (`reachResolver.ts`).
- Ship `c80 tests <file::fn> [--discover-only]`: request-capped upward BFS (`callWalk.ts`), `testDiscovery.ts`, destructive-fixture exclusion (`testExclusion.ts`), non-forgeable test execution (`coveringTestRun.ts`), and 78x failure compression (`failureDigest.ts`). Keep TypeScript's honest test-level refusal while delivering real TS callers/blast in `c80 callers`.

**Exit bar:** Live fixture tests pass on Rust, Go, TypeScript, and Python; destructive C#/integration-shaped fixtures are excluded and reported by name; `provenZero` is never `true` after any failed request or hit bound; `failureDigest` stays within token budget on multi-failure captures.

---

## Session 3: Falsification Benchmark & Go/No-Go Gate

No new features. Measure whether `c80` actually reduces cost, turns, retries, and wall-clock time for mainstream CLI harnesses (Claude Code, Codex, OpenCode, AGY).

- Write the concise `SKILL.md` / `AGENTS.md` snippet teaching agents when to invoke `c80 shape`, `c80 callers`, `c80 verify`, and `c80 tests` (and when to stick with `rg`).
- Freeze a stratified task suite sampled from real git history across **Rust, Go, and TypeScript** (single-file bugfix, cross-file feature, signature refactor) graded by independent held-out test suites, never agent-written tests.
- Run >= 3 repetitions per task across three arms with identical git-HEAD resets and identical pre-warmed build caches:
  - **Arm A (Control):** `rg` + file reads + raw shell commands.
  - **Arm B (Raw LSP baseline):** raw LSP wrapper / native LSP on at least Rust (separating "any LSP beats grep" from Column 80's synthesis layer).
  - **Arm C (Treatment):** `c80` CLI via `SKILL.md`.
- Record and publish `docs/cli-benchmark-results.md` with separate cold vs. warm timings, separate uncached/cached/output token counts, turns, compile/test retry rounds, and transcript audits for `c80` adoption vs. redundant double-reads.

**Stop gate:** If Arm C does not clearly beat both Arm A and Arm B on turns, retries, and uncached tokens, scuttle the ship and archive the branch. Do not spend Sessions 4 and 5 polishing a tool that loses its arm.

---

## Session 4: Standalone C# Roslyn, Thin 4-Tool `c80 mcp`, and Harness Hooks

Runs only if Session 3 clears the gate.

- **Standalone Roslyn (`src/cli/roslynSetup.ts`):** `C80_ROSLYN_DLL` -> `~/.cache/c80/roslyn/<version>/Microsoft.CodeAnalysis.LanguageServer.dll` (populated via ratified sha256-pinned `c80 setup csharp`) -> opportunistic VS Code C# extension fallback -> honest refusal. Multi-project `.sln`/`.slnx`/`.csproj` loader on startup.
- **C# `provenZero` honesty gate:** Verify `serverCapabilities.callHierarchyProvider` (`dotnet/roslyn` #82865) before calling `prepareCallHierarchy`. Because `workspace/projectInitializationComplete` does not guarantee stable `references`/`callHierarchy`, report `unverifiedWarm` instead of `provenZero: true` unless solution-wide readiness is positively confirmed.
- **Thin `c80 mcp` adapter (`src/cli/mcp.ts`):** Stdio JSON-RPC 2.0 server exposing strictly 4 coarse tools (`inspect_type`, `inspect_callers`, `covering_tests`, `verify_and_diagnose`), forwarding every call over the shared `c80d` socket. Never spawns its own LSPs.
- **Harness integration packs:** Drop-in `PostToolUse` verify/test hook for Claude Code, plus tested `SKILL.md` / config snippets for Codex, OpenCode, and AGY. Measure and record the exact per-turn token delta of the 4-tool MCP schema vs. the CLI `SKILL.md`.

**Exit bar:** C# `shape`/`verify`/`callers`/`tests` pass without VS Code installed; three concurrent `c80 mcp` clients share one warm `c80d`; hook smoke test runs under `--no-wait` without stalling an agent on cold start.

---

## Session 5: High-Leverage Crossovers (Human-Selected)

Pick the top 1-2 slices based on what hurts most during Sessions 1-4 dogfooding. Every slice rides the existing `c80d` socket and ships behind its own independent `goal.md`:

- **5A. VS Code warm-LSP loopback bridge + `c80 context`:** Opt-in read-only loopback socket in Column 80 sharing live editor LSPs (zero duplicate RAM, unsaved buffers, Pylance) and pinned `ContextBlockStore` ranges with terminal agents.
- **5B. Reverse delegation (`c80 implement <file::fn>`) + surgical scope fence (`span.ts`, `scaffoldKeep.ts`):** Frontier agent drafts signatures, docs, and `// step` sketches; local Ollama 30B implements leaf bodies behind 2-round compiler-directed repair and strict byte-boundary checks.
- **5C. Offline codebase-grounded voice dictation (`c80 dictate`):** `column80-capture` + `whisper-server` + `spokenName.ts` + `tightenRatify.ts` piping symbol-verified prompts into terminal agents.
- **5D. AI PR-reviewer truth pack (`c80 pr-pack main..HEAD`) + doc drift lint (`c80 docs check`):** `criticizeReach` + `criticizeBlast` + `provenZero` test-gap report + `tightenRatify`/`tightenFlags` over PR diffs (and optional LLM-backed `c80 critique` if warranted).
