# Technical Implementation Plan: VS-Code-Free `c80` CLI, Daemon, and MCP

Concept, rationale, measured baselines, and crossovers live in [agent-cli-mcp.md](agent-cli-mcp.md). Delivery status and session exit bars live in [cli-roadmap.md](cli-roadmap.md). Empirical falsification results live in [cli-benchmark-results.md](cli-benchmark-results.md). This document is the concrete engineering plan to build the standalone `c80` CLI, workspace daemon (`c80d`), and optional thin MCP adapter (`c80 mcp`) with zero runtime or build-time dependency on VS Code.

**Current status (`feat/c80-cli`):** Phases 1, 2, the `c80 callers` half of Phase 3, and the Phase 4 falsification gate (109 runs) are shipped and verified across Rust, Go, TypeScript/JS, and Python (`15,886` unit tests, `370` CLI tests, `21/21` real-repo dogfooding across `column-80`, `arrow-rs-object-store`, and `badger`). `c80 tests` was deferred to optional Phase 5/Session 4 scope after the benchmark showed agents prefer repo-native test runners. Standalone CLI release packaging, standalone C# Roslyn, and thin `c80 mcp` remain for Session 4.

## Invariants and hard boundaries

1. **Zero `vscode` dependency anywhere in the CLI/daemon build.** Neither `src/cli/` nor `src/core/` may import `vscode`. The CLI compiles under its own `tsconfig.cli.json` (which excludes `@types/vscode`) and bundles via esbuild without `external: ["vscode"]`, turning any accidental editor import into an immediate build failure.
2. **Column 80 extension and `.vsix` stay untouched.** No agent mode, no MCP server, and no CLI binaries enter `src/vscode/extension.ts` or the packaged `.vsix`. Add `dist/c80*.cjs` to `.vscodeignore` and keep CLI builds behind a dedicated `npm run build:cli` script rather than `vscode:prepublish`.
3. **Zero edits to frozen contract tests or text-pinned VS Code files.** `test/blind*.test.cjs` stays untouched. Do **not** move `resolvePrefill` or `PrefillLang` out of `src/vscode/fnGen.ts`: four existing unit tests (`review-v50-p1-settle`, `impl-v45-p3-budget`, `adversarial-v52-p2`, `impl-v48-p1-context-dial`) assert directly against `src/vscode/fnGen.ts` source text.
4. **Offline after setup.** No runtime network calls. Preserve all offline pins (`GOPROXY=off`, `GOWORK=off`, `GOENV=off`, `dotnet build --no-restore`, local walk-up `node_modules/typescript`, local `~/.cargo/registry/src/`) and add `CARGO_NET_OFFLINE=true` to `RustOracle` and `catalog.ts` (currently missing). The sole opt-in network path is an explicit one-time `c80 setup csharp` download in Phase 5.
5. **Epistemic honesty on the wire.** Every CLI and MCP response preserves refusal and truncation fields (`droppedBy`, `provenZero`, `unverifiedWarm`, `filterMatchedNothing`, `buildError`, `environmentError`, dark-site counts). Empty, settling, or truncated answers never masquerade as clean zeros.

## Target layout and build graph

Keep `src/core/` as the shared pure engine. Add `src/cli/` beside `src/vscode/` so both surfaces share one codebase without copy-paste drift:

```text
tsconfig.cli.json          # includes src/core + src/cli only; excludes @types/vscode
src/
  core/                    # existing 128 pure TS modules + targeted headless fixes
  vscode/                  # existing VS Code extension (untouched)
  cli/
    c80.ts                 # thin CLI client (auto-spawns c80d, prints text or --json)
    c80d.ts                # per-repo Unix-socket / named-pipe daemon
    mcp.ts                 # Phase 5: thin stdio MCP adapter forwarding to c80d
    protocol.ts            # NDJSON wire schemas shared by c80, c80d, mcp
    projectPool.ts         # per-(languageProjectRoot, languageId) warm extractor pool + locks
    tsWorker.ts            # worker_threads host isolating synchronous TsLsExtractor CPU work
    diskSync.ts            # tracked-URI mtime sync + ignored-dir watcher + manifest invalidation
    addressing.ts          # symbol-name-first resolution (TypeName, file::fn, :line fallback)
    roslynSetup.ts         # Phase 5: standalone Roslyn resolver + explicit `c80 setup csharp`
    commands/
      shape.ts             # `c80 shape <TypeName>` (calls resolveCrossFileShape + walkDataShape)
      callers.ts           # `c80 callers <file::fn>` (blast + workspace-only usages + opt-in --reach)
      verify.ts            # `c80 verify <file>` (oracle + per-file grouped remediation)
      tests.ts             # `c80 tests <file::fn>` (covering walk + safe run + failureDigest)
```

Build configuration:

- Add `npm run build:cli` running a separate `esbuild.cli.mjs` targeting `node22` CJS: `src/cli/c80.ts` -> `dist/c80.cjs` (`#!/usr/bin/env node`), `src/cli/c80d.ts` -> `dist/c80d.cjs`, `src/cli/tsWorker.ts` -> `dist/tsWorker.cjs`. Align `@types/node` with the `node22` engine floor in `package.json`.
- Keep `dist/c80*.cjs` and `dist/tsWorker.cjs` listed in `.vscodeignore` so `vsce package` never ships CLI artifacts inside the extension.
- Resolve `pyright` via `require.resolve("pyright/package.json")` (falling back to the existing upward walk) so non-hoisted `pnpm` layouts work alongside standard `npm` installs.

## Language backends and required fixes in `src/core/`

| Language | Headless LSP (`src/core/`) | Headless Oracle (`src/core/`) | Standalone runtime requirement |
|---|---|---|---|
| Rust | `RaLspExtractor` (`raLspClient.ts`) | `RustOracle` (`compilerOracle.ts`) | `rust-analyzer` + `cargo` on `PATH` |
| TypeScript / JS | `TsLsExtractor` (`tsLsExtractor.ts`, in `tsWorker.ts`) | `TsOracle` (`tsOracle.ts`) | Target project's own walk-up `node_modules/typescript` (in-process Node LS) |
| Go | `GoLspExtractor` (`goLspExtractor.ts`) | `GoOracle` (`goOracle.ts`) | `gopls` + `go` on `PATH` |
| Python | `PyLspExtractor` (`pyLspExtractor.ts`) | `PyOracle` (`pyOracle.ts`) | Bundled `pyright` npm dep + project `.venv` |
| C# (Phase 5) | `CsLspExtractor` (`csLspExtractor.ts`) | `CsOracle` (`csOracle.ts`) | `dotnet` SDK >= 8 on `PATH` + standalone `Microsoft.CodeAnalysis.LanguageServer.dll` |

Concrete defects in `src/core/` that must be fixed before `c80d` can rely on these transports:

1. **Unique `CsOracle` SARIF paths (`src/core/csOracle.ts:302-305`):** Today `sarifPath(crateRoot)` writes to a deterministic `/tmp/column80-cs-<sha1>.sarif` and `unlinkSync`s it on parse with no lock in `runOracleCheck`. Parallel CLI calls or a live VS Code window corrupt each other's SARIF output. Fix: allow a per-run unique SARIF file inside a `0700` user temp directory (and serialize builds per project root inside `c80d`).
2. **Invalidatable coverage caches and marker-less Python roots (`src/core/compilerOracle.ts:210-217, 784-797`):** Export an `invalidateCoverageCache(root?)` hook so manifest edits (`tsconfig.json`, `*.csproj`) clear `coverageWinner` and `coverageDark` without restarting `c80d`. Instantiate `PyOracle` with `{ workspaceFolders: [projectRoot] }` so marker-less Python repos do not silently return `detectCrateRoot === undefined`.
3. **Offline pins and `.cargo-lock` isolation (`raLspClient.ts`, `compilerOracle.ts`, `catalog.ts`):** Add `CARGO_NET_OFFLINE=true` to `RustOracle` and `catalog.ts` spawns. Pass `cargo: { buildScripts: { enable: true }, targetDir: true }` in `raLspClient.ts` so `rust-analyzer` stops contending on `target/.cargo-lock` with `c80 verify` and `c80 tests`.
4. **Windows URI encoding (`raLspClient.ts:706`, `csLspExtractor.ts:785`, `pyLspExtractor.ts:828`):** Replace manual `"file://" + fsPath.split("/")...` helpers with `pathToFileURL(fsPath).href` (already used in `tsLsExtractor.ts:310`).
5. **`PyLspExtractor` 9-second stub stall and `applyEdit` reset (`pyLspExtractor.ts:241-287`):** `ready()` polls `publishDiagnostics` for up to 9s (`60 * 150ms`) on every URI, including `.pyi` stubs and `.venv/site-packages` files where `pyright` under `openFilesOnly` never publishes diagnostics. Skip diagnostic polling for external/stub URIs, clear per-URI settled state on `applyEdit`, and open one workspace `.py` file on startup so `workspace/symbol` is armed (`pyLspExtractor.ts:598`).
6. **`RaLspExtractor` readiness fallback and `workspace/symbol` isolation (`raLspClient.ts:242-262`):** Guard `whenReady` against workspaces where `cachePriming` is disabled (do not hang 120s waiting for a token that never arrives). Keep Rust `workspace/symbol` lookup on a CLI-only helper (not wired into `RaLspExtractor.resolveTypeCursorByName` by default) so headless Rust live tests do not diverge from `RaCommandExtractor`. Configure `workspace.symbol.search.scope: "workspace_and_dependencies"` when querying external crate types, and narrow `SymbolInformation.location.range` to the identifier token before hovering so doc-comment lines never swallow struct fields.
7. **`TsLsExtractor` solution configs, worker isolation, and `closeDocument` (`tsLsExtractor.ts:110-184`):** Follow solution-style `tsconfig.json` `references` (matching `TsOracle.coverageFallbackProjects` in `tsOracle.ts:176-201`) so composite/Vite repos do not load empty `parsed.fileNames`. Run `TsLsExtractor` inside `tsWorker.ts` (`worker_threads`) so synchronous TS program builds never starve concurrent Rust/Go/Python queries on `c80d`'s main loop. Add `closeDocument(uri)` (deleting from `overlays`) and track changed project files via `diskSync.ts` rather than running synchronous `statSync` across `node_modules/**/*.d.ts` on every TS sync.
8. **Shared `openDocument`/`closeDocument`/`ensureOpen` tracking across stdio clients:** Expose tracked opened URIs from `CsLspExtractor` and `PyLspExtractor` (today their private `ensureOpen()` freezes files in LSP memory invisibly to external callers). Add idempotent `ensureOpen`, `closeDocument`, and `workspace.didChangeWatchedFiles` capability negotiation (plus `client/registerCapability` handling) across `RaLspExtractor`, `GoLspExtractor`, `CsLspExtractor`, and `PyLspExtractor`.

## Lifting only what is actually needed out of `src/vscode/`

Skip lifting `resolvePrefill` (`fnGen.ts:2713-3581`, ~3,400 transitive lines pinned by 4 unit tests) and skip lifting `resolveSurfaceInjection` wholesale (`oracleSurface.ts:3309-4454`). Both are local-30B single-function prompt builders; CLI agents do not need them. Only three small seams need headless implementations:

### 1. Headless call hierarchy (`src/core/callHierarchyLsp.ts`)

Add `prepareCallHierarchy(cursor)` and `incomingCalls(item)` to the stdio LSP clients (`raLspClient.ts`, `goLspExtractor.ts`, `pyLspExtractor.ts`, and `csLspExtractor.ts` in Phase 5, verified that `pyright` 1.1.411 implements `callHierarchyProvider`), advertising `textDocument.callHierarchy: { dynamicRegistration: false }` and checking the server's `initialize` `callHierarchyProvider` capability before issuing calls.

For TypeScript, wire `ts.LanguageService.prepareCallHierarchy` / `provideCallHierarchyIncomingCalls` (falling back to `references()` if needed) inside `TsLsExtractor` so `c80 callers` delivers real direct callers and blast counts across all five languages. Keep TypeScript's honest refusal for **test-level** discovery in `c80 tests` (`RUN_TESTS_LANGS` in `coveringTestRun.ts`), since `tsserver` collapses test callers to file-level `Module` items.

### 2. Headless `resolveReach` (`src/core/reachResolver.ts`)

Extract the pure definition-walk loop from `src/vscode/criticizeReachResolver.ts` over injected `{ definition, readLines, isInWorkspace }` deps (~60 lines). Expose it in `c80 callers --reach` (opt-in rather than default, so frontier agents do not pay up to 24 sequential `definition()` round trips unless they ask for callee contracts).

### 3. Symbol-name-first addressing (`src/cli/addressing.ts`)

Promote `documentSymbolsForTest(uri)` on all five headless transports to `documentSymbols(uri)`. Resolve `file::fn` (`Type::method`, `Class.method`, plus `:line` fallback) using `symbols.ts`, carrying `KindScheme = "vscode" | "lsp"` (`tightenRatify.ts:68`) explicitly so 1-indexed LSP `SymbolKind` values never collide with 0-indexed VS Code values.

For `c80 shape <TypeName>`: require `--file <path>` or `--lang <id>` in polyglot workspaces when multiple language roots exist (or return an explicit disambiguation error naming the matching languages/files rather than guessing). Call `resolveCrossFileShape` + `walkDataShape` + `importLineFor` directly.

For `c80 verify <file> --remediate`: run the language's `CompilerOracle`, then **filter diagnostics to `<file>`** (or group all crate diagnostics by their resolved file URI and load each file's own `TextSource`) before calling `classifyHallucination` + `extractor` + `assembleSurfacePayload` + `catalog.ts` / `cfgScan.ts`. Never feed another file's line/column into `<file>`'s cursor. Note that `orderSurfaceByRelevance` (`surfaceRelevance.ts:92-98`) currently matches only Rust's `API surface for \`X\`` header; generalize its header matcher before enabling relevance ordering on TS/Go/Python/C#.

## Daemon (`c80d`), project keying, and disk sync

Cold LSP startup rules out stateless CLI spawns (`rust-analyzer` 32s `whenReady`, Roslyn 6.7-12s cold, vs. 0.4-13.9ms warm `workspace/symbol`).

### Socket, locks, and monorepo keying

- **Bounded socket path:** Truncate `sha256(realpath(repoRoot))` to 16 hex chars inside a short `0700` user runtime dir (`${XDG_RUNTIME_DIR ?? "/tmp"}/c80-${uid}/${hash16}.sock`, keeping total `sun_path` well under macOS's 104-byte and Linux's 108-byte kernel limits; `\\.\pipe\c80d-${user}-${hash16}` on Windows).
- **Single-daemon startup without TOCTOU:** Acquire startup ownership with an atomic directory lock (`fs.mkdirSync(lockDir)`) plus a real socket connect probe before ever unlinking a stale socket after `SIGKILL`. Clean up socket, lock dir, and any Roslyn `/tmp/cs-lsp-log-*` dir on exit (`SIGTERM`/`SIGINT`/idle reap via `signalChild.ts`).
- **Separate repo socket root from language project root:** One `c80d` serves a repository root, while `projectPool.ts` keys warm extractors by `(languageProjectRoot, languageId)`:
  - Rust: outermost `[workspace]` `Cargo.toml` (not `RustOracle.detectCrateRoot`, which returns the member crate and would spawn duplicate `rust-analyzer` instances).
  - TypeScript: nearest `tsconfig.json` (resolving composite `references`).
  - Go: nearest `go.mod`.
  - Python: nearest `pyproject.toml`/`pyrightconfig.json` (falling back to `repoRoot`).
  - C# (Phase 5): `.sln`/`.slnx` root or discovered `.csproj` set.
- **Two separate locks inside `c80d`:**
  1. **Per-extractor RW-lock:** Shared across concurrent read queries (and held across multi-request `callWalk` traversals so `didChange` cannot invalidate `CallHierarchyItem` handles mid-walk); exclusive only during `diskSync`.
  2. **Per-project-root build lock:** Serializes `c80 verify` and `c80 tests` (`cargo`, `dotnet` SARIF, `go test -c`) without blocking fast 2ms `c80 shape` LSP queries.

### Reliable on-disk synchronization (`src/cli/diskSync.ts`)

Do **not** run unfiltered `fs.watch({ recursive: true })` on Linux (it descends into `node_modules`, `target`, `.venv`, and `.git`, exhausting `inotify` watches) and do **not** rely solely on `git status --porcelain` (it fails in non-git directories, misses gitignored generated files, and silently misses `git checkout`/`commit`/`reset` when a dirty file becomes clean again).

Instead, layer three cheap checks in `diskSync.ts`:

1. **Always stat every LSP-opened URI + the queried target file** (comparing `mtimeMs` + `size`, falling back to content hash if `mtimeMs` granularity collides). Push `applyEdit` for changed files and `closeDocument` for deleted files.
2. **Watch only source directories + `.git/HEAD` and `.git/index`** (explicitly skipping `node_modules`, `target`, `.venv`, `.git/objects`, `bin`, `obj`, `dist`), recording touched/created/deleted paths into a dirty set drained under the exclusive RW-lock before the next query. On `.git/HEAD` or `.git/index` changes, re-stat all opened URIs.
3. **Manifest invalidation:** When `Cargo.toml`, `go.mod`, `tsconfig.json`, `*.csproj`, or `pyproject.toml` changes, call `invalidateCoverageCache(projectRoot)`, drop cached `cargo metadata`, and reload or cleanly restart the affected extractor.

### Readiness policy

- `c80 verify` (without `--remediate`) needs **zero LSP** and executes immediately.
- LSP-backed commands wait up to `--wait-ready 45s` on cold start (or fail fast with `{ status: "warming", elapsedMs }` under `--no-wait` for hooks). `c80 warm` pre-warms `c80d` asynchronously at session start.

## CLI surface (and Phase 5 thin MCP)

Four focused commands in v1 (plus operational CLI-only `c80 warm`, `c80 status`, `c80 stop`, and Phase 5 `c80 setup csharp`):

| CLI command | Phase 5 MCP tool (`c80 mcp`) | Core modules exercised |
|---|---|---|
| `c80 shape <TypeName...> [--file <f> \| --lang <l>] [--budget <tok>]` | `inspect_type` | `crossFileShape.ts`, `dataShape.ts`, `macroMembers.ts`, `rustHoverRecovery.ts`, `memberVisibility.ts`, `tightenRatify.ts`, `rustReach.ts` (plus `definedLine`, Rust `#[derive]`, Go `pkg.Type`/exported-first/`const` enums, TS literal unions, `--file` disambiguation, batch mode) |
| `c80 callers <file::fn> [--reach] [--usages] [--max-callers <n>]` | `inspect_callers` | `callHierarchyLsp.ts`, `criticizeBlast.ts`, `usageWindows.ts` (**workspace-only filter enforced**), opt-in `reachResolver.ts` |
| `c80 verify <file> [--remediate]` | `verify_and_diagnose` | 5 `CompilerOracle`s, `compilerDirected.ts`, `catalog.ts`, `cfgScan.ts`, `crateResolution.ts`, per-file grouped surface injection |
| `c80 tests <file::fn> [--discover-only]` *(deferred to optional Session 4)* | `covering_tests` | `callWalk.ts`, `testDiscovery.ts`, `testClassify.ts`, `testExclusion.ts`, `coveringTestRun.ts`, `tddLang.ts`, `failureDigest.ts` |

`usageWindows` in `c80 callers` **must enforce a workspace-only URI filter** before cutting windows; [compiler-oracle.md](architecture/compiler-oracle.md) already proved unfiltered windows leak 51% outside the workspace and hurt accuracy.

## Staged implementation and falsification gate

Build order deliberately runs the falsification benchmark **before** standalone Roslyn and `c80 mcp` so neither is built unless the core CLI beats grep and raw LSP on real tasks.

### Phase 1: Pure-Node build + zero-LSP `c80 verify`
- Add `tsconfig.cli.json`, `esbuild.cli.mjs`, `npm run build:cli`, and `.vscodeignore` entries.
- Fix `CsOracle` per-run SARIF path, `CARGO_NET_OFFLINE=true`, `PyOracle` `workspaceFolders`, and `invalidateCoverageCache`.
- Ship `c80 verify <file>` across all 5 `CompilerOracle`s (compact text + `--json`).
- Tests: bundle contains zero `vscode` references; concurrent `c80 verify` runs on C# do not clobber SARIF; TS excluded files report inapplicable rather than green; Rust catches `#[cfg(test)]` errors.

### Phase 2: `c80d` daemon + safe `diskSync` + `shape` + per-file `verify --remediate`
- Build `c80d` (bounded `0700` socket path, atomic lockdir, RW-lock + per-root build lock, idle reap), `diskSync.ts`, `projectPool.ts` (monorepo project-root keying), and `tsWorker.ts` (`TsLsExtractor` in `worker_threads` with solution-style `tsconfig.json` support).
- Fix `pathToUri` (`pathToFileURL`), `PyLspExtractor` 9s stub stall + startup `.py` open, `RaLspExtractor` `cargo.targetDir: true` + `whenReady` fallback, and stdio `ensureOpen`/`closeDocument`/`didChangeWatchedFiles` tracking.
- Ship `c80 shape` (calling `resolveCrossFileShape` + `walkDataShape` + `importLineFor` directly, zero changes to `src/vscode/fnGen.ts`) and `c80 verify <file> --remediate` (grouped per resolved diagnostic file URI).
- Tests: parallel `c80` calls spawn one `c80d`; file edit/create/delete/`git checkout` invalidates stale symbols within one query; `droppedBy` and `importLineFor` verify against fixture repos.

### Phase 3: Headless call hierarchy + `callers` + `tests` (Rust, Go, TypeScript, Python)
- Add `prepareCallHierarchy` / `incomingCalls` to `RaLspExtractor`, `GoLspExtractor`, `PyLspExtractor`, and `TsLsExtractor` (plus `reachResolver.ts`).
- Ship `c80 callers <file::fn>` (blast radius + workspace-only usage windows + opt-in `--reach`) and `c80 tests <file::fn>` (`coveringTestRun.ts` + `testExclusion.ts` + non-forgeable test parse + `failureDigest.ts`).
- Tests: TS returns real callers/blast in `c80 callers` while honestly refusing test-level discovery in `c80 tests`; destructive fixtures are excluded and reported; `provenZero` stays false whenever any request fails or hits a bound; `failureDigest` stays bounded.

### Phase 4: Falsification gate (before Roslyn setup and MCP)
Run a controlled benchmark across **Rust, Go, and TypeScript** in Claude Code, Codex, and AGY before writing Phase 5:

- **Three arms:** (A) `rg` + file reads + raw shell, (B) raw LSP baseline (e.g., `cclsp` / native LSP on at least Rust) to isolate the synthesis layer's lift from "any LSP beats grep", (C) `c80` via a short `SKILL.md`.
- **Task suite:** Freeze a stratified set sampled from real git history (single-file bugfix, cross-file feature, signature refactor) before running any arm. Grade against independent held-out tests, never agent-written tests, with >= 3 repetitions per task.
- **Confound controls:** Reset git HEAD and pre-warm identical `target/`/`node_modules` build caches before every arm. Report **cold and warm** timings separately, track **uncached input tokens, cached input tokens, and output tokens** separately, and audit transcripts for `c80` non-adoption or redundant double-reading (`c80` + full `read_file` on the same file).

Aye, if the loot from Arm C does not cleanly beat both Arm A and Arm B on turns, retries, and uncached tokens, scuttle the ship and stop here.

### Phase 5 (gated on Phase 4): Standalone C# Roslyn + `c80 mcp`
- **Standalone Roslyn (`roslynSetup.ts`):** Resolve `C80_ROSLYN_DLL` -> `~/.cache/c80/roslyn/<ver>/Microsoft.CodeAnalysis.LanguageServer.dll` (fetched via ratified `c80 setup csharp` with sha256 pin) -> opportunistic VS Code C# extension fallback -> honest refusal. Discover `.sln`/`.slnx`/`.csproj` sets on startup.
- **C# `provenZero` honesty gate:** Inspect `initialize` `serverCapabilities.callHierarchyProvider` (refuse cleanly on older DLLs lacking `dotnet/roslyn` #82865). Because `workspace/projectInitializationComplete` does not guarantee stable `references`/`callHierarchy` on Roslyn ([surface-injection.md](architecture/surface-injection.md)), never emit `provenZero: true` on C# unless solution-wide readiness is positively confirmed; report `unverifiedWarm` instead.
- **`c80 mcp`:** Thin stdio JSON-RPC 2.0 server exposing only the 4 coarse tools (`inspect_type`, `inspect_callers`, `covering_tests`, `verify_and_diagnose`), forwarding every call over the shared `c80d` socket.

## Deferred deliberately (not in v1)

- **`c80 critique`:** Cut from v1. Locating `file::fn` requires LSP `documentSymbol` (`criticizeSlice.ts` refuses text scanning), and 4 of 14 dimensions (`criticizeHonesty.ts`) unconditionally return `blind` without an LLM judge, leaving only 10 static checks (8 on TypeScript). Revisit only as an opt-in LLM-backed PR-review helper once `c80d` ships.
- **VS Code loopback bridge:** Build only after standalone `c80d` clears Phase 4, so headless independence is never masked by an open editor.
- **Reverse delegation (`c80 implement`), offline voice dictation (`c80 dictate`), and blank-value TDD CLI:** Independent vertical slices that ride the same `c80d` socket once the core navigation/verify loop proves itself.
