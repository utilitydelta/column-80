# Goal: `c80` CLI Session 1 (Build Foundation, `c80d` Daemon, `verify`, `shape`)

Read [ARCHITECTURE.md](../../../ARCHITECTURE.md), [docs/agent-cli-mcp.md](../../agent-cli-mcp.md), [docs/agent-cli-mcp-plan.md](../../agent-cli-mcp-plan.md), and [docs/cli-roadmap.md](../../cli-roadmap.md) first.

This session ships the standalone, VS-Code-free `c80` CLI and per-workspace `c80d` daemon for **Rust, TypeScript/JavaScript, Go, and Python** (plus zero-LSP `c80 verify` for C# via `CsOracle`). It ends with live dogfooding of `./dist/c80.cjs` against the `column-80` repository itself.

## Hard Constraints (Non-Negotiable)

1. **Zero `vscode` dependency in CLI/daemon:** Neither `src/core/` nor `src/cli/` may import `vscode`. `tsconfig.cli.json` must exclude `@types/vscode` (`"types": ["node"]`), and `esbuild.cli.mjs` must **not** list `"vscode"` in `external`.
2. **Never edit `src/vscode/*` or `test/blind*.test.cjs`:** Do not touch `src/vscode/fnGen.ts` (four unit tests assert against its raw source text) and never modify frozen blind contract tests.
3. **Never pollute the `.vsix`:** Add `dist/c80*.cjs`, `dist/tsWorker.cjs`, `esbuild.cli.mjs`, and `tsconfig.cli.json` to `.vscodeignore`. Keep CLI builds behind `npm run build:cli`, separate from `npm run build` / `vscode:prepublish`.
4. **Zero new runtime npm dependencies:** Build everything in Session 1 with Node >= 22 stdlib, existing `src/core/` modules, and the already-installed `pyright` dep.
5. **Test commands on Mac / headless:** Run `npm run test:unit`, `npm run typecheck`, `npm run typecheck:cli`, and `npm run build:cli`. **Never run `npm test` or `npm run test:live`** (those require Ollama + RTX 5080 + Roslyn).
6. **macOS correctness invariants:**
   - Canonicalize `workspaceRoot`, `projectRoot`, and test fixture paths with `fs.realpathSync()` everywhere (macOS `/var` -> `/private/var` symlink mismatch breaks path-identity checks).
   - Keep Unix domain socket paths strictly `< 100` bytes (macOS `sun_path` limit is 104 bytes; `XDG_RUNTIME_DIR` is unset on macOS). Default to `${C80_RUNTIME_DIR ?? path.join("/tmp", "c80-" + uid)}/${hash16}.sock` with `0700` dir mode and `0600` socket mode (`\\.\pipe\c80d-${user}-${hash16}` on Windows).
   - Never rely on unfiltered `fs.watch({ recursive: true })`; explicitly skip `node_modules`, `target`, `.venv`, `.git/objects`, `bin`, `obj`, `dist` so Linux `inotify` does not hit `ENOSPC`.
7. **Out of scope for Session 1 (do NOT build):** `c80 callers`, `c80 tests`, `c80 critique`, `c80 mcp`, standalone Roslyn downloader, VS Code loopback bridge, voice dictation, or `c80 implement`.

---

## Frozen Wire & CLI Contract (Blind Oracle Surface)

Every test authored by the Blind Oracle Agent binds to this exact contract.

### Environment Variables (Mandatory for Deterministic Testing)

- `C80_RUNTIME_DIR`: Override socket/lock base directory (all tests MUST set an isolated temp dir via `fs.realpathSync(fs.mkdtempSync(...))` so test daemons never collide with a live workspace daemon).
- `C80_IDLE_MS`: Override daemon idle shutdown timeout in milliseconds (default `900000` = 15 minutes; tests set e.g. `400` to prove idle reaping fast).

### Exit Codes

- `0`: Command succeeded (clean `verify`, resolved `shape`, or `warm`/`status`/`stop` succeeded).
- `1`: Valid check ran and reported diagnostics (`c80 verify` returned `verdict: "errors"`).
- `2`: Usage error, refusal (unsupported language, ambiguous polyglot type, daemon warming under `--no-wait`, missing toolchain), or runtime error.

### JSON Envelope (`--json`)

Every command with `--json` prints a single JSON object to stdout (never mixed with stderr logs):

```ts
export interface CliEnvelope<T = unknown> {
  ok: boolean;
  command: "verify" | "shape" | "warm" | "status" | "stop";
  result?: T;
  error?: {
    code:
      | "usage"
      | "unsupported-language"
      | "ambiguous-language"
      | "not-found"
      | "ambiguous-symbol"
      | "warming"
      | "toolchain-missing"
      | "daemon-error"
      | "internal";
    message: string;
    details?: unknown;
  };
  meta: {
    workspaceRoot: string;
    projectRoot?: string;
    languageId?: string;
    coldStartMs?: number;
    syncMs?: number;
    queryMs: number;
    warnings: string[];
  };
}
```

### Commands

1. **`c80 verify <file> [--remediate] [--json] [--wait-ready <ms>] [--no-wait]`**
   - Without `--remediate`: runs zero-LSP via the language's `CompilerOracle` (all 5 languages: Rust, TS/JS, Go, Python, C#).
   - With `--remediate`: runs the oracle, then filters/groups error diagnostics **by their resolved file URI** (never feeding another file's line/column into `<file>`'s cursor), and runs `classifyHallucination` + `c80d` LSP extraction + `assembleSurfacePayload` + `catalog.ts`/`cfgScan.ts` per diagnostic file.
   - `result` shape:
     ```ts
     {
       verdict: "clean" | "errors" | "inapplicable" | "crashed";
       file: string;
       languageId: string;
       projectRoot?: string;
       reason?: string;
       diagnostics: Array<{
         file: string;
         line: number;
         column: number;
         severity: string;
         code?: string;
         message: string;
         rendered: string;
         inTargetFile: boolean;
       }>;
       remediation?: Array<{
         file: string;
         hallucinationClass: string;
         payload: string;
         qualifyEdit?: { range: unknown; newText: string };
       }>;
     }
     ```
   - Exit code: `0` on `clean` or `inapplicable` (with `reason` populated); `1` on `errors`; `2` on `crashed` or refusal.

2. **`c80 shape <TypeName> [--file <path>] [--lang <id>] [--budget <tokens>] [--json] [--wait-ready <ms>] [--no-wait]`**
   - Resolves `<TypeName>` directly through `resolveCrossFileShape` + `walkDataShape` + `importLineFor` (and `rustReach.ts` for Rust). Never invokes `src/vscode/fnGen.ts`.
   - In polyglot repos with multiple detected language roots, if neither `--file` nor `--lang` is given, return exit `2` with `error.code = "ambiguous-language"` naming the candidate languages.
   - `result` shape:
     ```ts
     {
       typeName: string;
       languageId: string;
       definedIn?: string;
       importLine?: string;
       defs: Array<{ name: string; def: string }>;
       block: string;
       dropped: string[];
       droppedBy: Array<{ name: string; cause: string }>;
       macroGenerated?: string[];
     }
     ```

3. **`c80 warm [--root <dir>] [--lang <id>] [--json]`**
   - Starts `c80d` for the resolved repo root if not running and initiates background warm-up without blocking for slow LSPs (returns `{ pid, socketPath, warming: string[] }`).

4. **`c80 status [--root <dir>] [--json]`**
   - Reports whether `c80d` is running, its `pid`, `socketPath`, uptime, and each pooled `(projectRoot, languageId)` extractor's state (`warming | ready | error`) and tracked-URI count. Returns `{ running: false, socketPath }` with exit `0` when stopped.

5. **`c80 stop [--root <dir>] [--json]`**
   - Gracefully shuts down `c80d`, disposes all child LSPs via `signalChild.ts`, removes the socket and lock dir, and exits `0` (idempotent when already stopped).

---

## Phases

### Phase 1: Pure-Node Build, `src/core/` Oracle Fixes, and Zero-LSP `c80 verify`

**Deliverables:**
- `tsconfig.cli.json` (`include: ["src/core", "src/cli"]`, `types: ["node"]`, strict parity with `tsconfig.json`).
- `esbuild.cli.mjs` emitting `dist/c80.cjs` (`#!/usr/bin/env node`), `dist/c80d.cjs`, and `dist/tsWorker.cjs` (`platform: "node"`, `target: "node22"`, no `vscode` external).
- `package.json` scripts: `"build:cli": "node esbuild.cli.mjs"`, `"typecheck:cli": "tsc -p tsconfig.cli.json --noEmit"`, and `"bin": { "c80": "./dist/c80.cjs" }`.
- `.vscodeignore`: ignore `dist/c80*.cjs`, `dist/tsWorker.cjs`, `esbuild.cli.mjs`, `tsconfig.cli.json`.
- Targeted `src/core/` fixes (must keep every existing `npm run test:unit` test green):
  1. `src/core/csOracle.ts`: support per-invocation unique SARIF path inside a `0700` user temp dir (keeping deterministic default only if explicitly needed by existing blind tests, or passing a unique path via `CsOracleDeps` / `buildCheckCommand` so concurrent CLI runs never collide).
  2. `src/core/compilerOracle.ts`: export `invalidateCoverageCache(root?: string): void` to clear `coverageWinner` and `coverageDark`; add `CARGO_NET_OFFLINE: "true"` to `RustOracle` check env (and `src/core/catalog.ts` `cargo metadata` spawn).
  3. `src/cli/commands/verify.ts`: instantiate `PyOracle` with `{ workspaceFolders: [workspaceRoot] }` so marker-less Python repos resolve cleanly; wire all 5 `CompilerOracle`s; implement compact text + `--json` envelope and exit codes.

**Blind Oracle Tests (Phase 1):**
- Bundle hygiene oracle: `dist/c80.cjs` contains zero `require("vscode")` / `from "vscode"` references; `npm run typecheck:cli` fails if a test file in `src/cli/` imports `vscode`.
- `c80 verify --json` contract tests:
  - Excluded TS file returns `verdict: "inapplicable"` (never unearned green) with exit `0`.
  - Broken TS file returns `verdict: "errors"` with exit `1` and located diagnostic (`inTargetFile: true`).
  - Concurrent `CsOracle` check invocations with unique SARIF paths do not clobber or unlink each other's SARIF files.
  - `invalidateCoverageCache(root)` allows a previously dark file to re-probe clean after `tsconfig.json` changes.
  - Unsupported file extension (e.g., `.md`) returns exit `2` with `error.code = "unsupported-language"`.

---

### Phase 2: `c80d` Daemon, Concurrency, `diskSync`, `tsWorker`, and Headless Transport Fixes

*Dedicated complex-state/concurrency phase per `implementation-loop` rules.*

**Deliverables:**
- `src/cli/protocol.ts`: NDJSON framing (`{ id, method, params }` / `{ id, ok, result?, error?, meta }`).
- `src/cli/c80d.ts` + `src/cli/c80.ts` daemon auto-spawn & lifecycle:
  - Canonical `realpathSync(repoRoot)` -> 16-hex SHA-256 socket path `< 100` bytes inside `0700` dir (`C80_RUNTIME_DIR` override).
  - Atomic lockdir (`fs.mkdirSync`) startup guard + connect-probe stale-socket recovery after `SIGKILL`.
  - Separate **per-extractor RW-lock** (shared reads, exclusive `diskSync`) and **per-project-root build lock** (serializes compiler runs without blocking LSP queries).
  - Idle shutdown governed by `C80_IDLE_MS`, disposing all extractors cleanly via `signalChild.ts` and removing socket/lock artifacts.
  - Operational commands: `c80 warm`, `c80 status`, `c80 stop`.
- `src/cli/projectPool.ts`:
  - Separates repo socket root from `(languageProjectRoot, languageId)` keying: Rust resolves outermost `[workspace]` `Cargo.toml` (not member crate); TS resolves nearest `tsconfig.json`; Go resolves nearest `go.mod`; Python resolves nearest `pyproject.toml`/`pyrightconfig.json` (else repo root).
- `src/cli/tsWorker.ts`:
  - Runs `TsLsExtractor` inside `worker_threads` so synchronous TypeScript program builds never block `c80d`'s event loop.
  - Supports solution-style `tsconfig.json` (`files: []` + `references`, mirroring `TsOracle.coverageFallbackProjects`) and `closeDocument(uri)`.
- `src/cli/diskSync.ts` + targeted `src/core/` transport fixes:
  - Replace manual `file://` string builders in `raLspClient.ts`, `csLspExtractor.ts`, and `pyLspExtractor.ts` with `pathToFileURL(fsPath).href`.
  - Expose tracked opened URIs + `closeDocument(uri)` + idempotent `ensureOpen(uri, text)` + `notifyWatchedFiles` (with `workspace.didChangeWatchedFiles` / `client/registerCapability` negotiation) across `raLspClient.ts`, `goLspExtractor.ts`, `pyLspExtractor.ts`, and `csLspExtractor.ts`.
  - Fix `PyLspExtractor`: skip 9-second `publishDiagnostics` wait on external/stub (`.pyi` / `.venv`) URIs, clear per-URI settled state on `applyEdit`, open one workspace `.py` file on startup so `workspace/symbol` is armed, and resolve `pyright` via `require.resolve("pyright/package.json")` fallback.
  - Fix `RaLspExtractor`: add `cargo: { buildScripts: { enable: true }, targetDir: true }` (prevents `.cargo-lock` fights) and add a quiet-window readiness fallback so disabled `cachePriming` does not hang 120s.
  - `diskSync.ts`: always stat tracked opened URIs + queried target file (`mtimeMs` + `size` + hash tiebreak); watch source dirs skipping `node_modules`/`target`/`.venv`/`.git/objects`/`bin`/`obj`/`dist` plus `.git/HEAD` & `.git/index`; on manifest edits (`Cargo.toml`, `go.mod`, `tsconfig.json`, `*.csproj`, `pyproject.toml`), call `invalidateCoverageCache` and refresh/restart the affected extractor.

**Blind Oracle Tests (Phase 2):**
- Socket path length `< 100` bytes on macOS-shaped temp paths (`/var/folders/...`) and realpath canonicalization (`/var` vs `/private/var` map to the same socket).
- **10-way parallel spawn chaos test:** 10 concurrent `c80 status`/`c80 warm` processes against a fresh `C80_RUNTIME_DIR` spawn **exactly 1** `c80d` PID and all 10 succeed.
- **Crash recovery test:** `SIGKILL` `c80d`, leave stale socket on disk, run `c80 status` / next command -> cleanly detects dead socket, recovers, and spawns a fresh daemon.
- **Idle reap test:** With `C80_IDLE_MS=400`, verify `c80d` exits cleanly and removes its socket after 400ms idle with zero orphan children.
- **Disk sync & `git checkout` staleness test:** Edit a TS fixture file on disk, verify `TsLsExtractor` (via `tsWorker`) sees the new symbol; revert the file on disk (simulating `git checkout`), verify the reverted symbol returns; delete a file and verify `closeDocument` drops it; edit `tsconfig.json` and verify cache invalidation fires.
- **RW-lock concurrency test:** Slow build lock does not block concurrent `c80 status` or LSP read requests on another project root.

---

### Phase 3: `c80 shape`, Per-File `c80 verify --remediate`, and Live Self-Dogfooding

**Deliverables:**
- `src/cli/addressing.ts`:
  - Promote `documentSymbolsForTest(uri)` on all 5 headless transports to `documentSymbols(uri)` with explicit `KindScheme = "lsp"`.
  - Add CLI-side Rust `workspace/symbol` lookup helper (do NOT silently alter `RaLspExtractor.resolveTypeCursorByName` if it would diverge from `RaCommandExtractor` in live tests; set `workspace.symbol.search.scope: "workspace_and_dependencies"` when searching external deps and narrow `location.range` to the identifier token before hovering).
  - Enforce polyglot `--file` / `--lang` disambiguation (`ambiguous-language` refusal when multiple language roots exist and neither flag is passed).
- `src/cli/commands/shape.ts`:
  - Resolves `<TypeName>` -> `resolveCrossFileShape` + `walkDataShape` + `importLineFor` (and `rustReach.ts` for Rust), preserving `dropped`, `droppedBy`, and `macroGenerated`.
- `src/cli/commands/verify.ts` (`--remediate` leg):
  - Filters/groups compiler error diagnostics by resolved file URI (loads each failing file's `TextSource`), runs `classifyHallucination` + `c80d` extractor + `assembleSurfacePayload` + `catalog.ts`/`cfgScan.ts`, and attaches per-file `remediation[]`.
- **Self-dogfooding e2e verification:**
  - Under an isolated `C80_RUNTIME_DIR`, run real commands against `column-80` itself:
    - `./dist/c80.cjs verify src/core/extraction.ts --json` -> exit `0`, `verdict: "clean"`.
    - `./dist/c80.cjs shape SurfaceExtractor --file src/core/extraction.ts --json` -> exit `0`, returns `SurfaceExtractor`'s real methods and `importLine`.
    - `./dist/c80.cjs stop --json` -> clean shutdown, zero lingering processes.
  - Also run real fixture e2e tests for any other toolchains present on the host (`rust-analyzer`/`cargo`, `gopls`/`go`, `pyright`), skipping gracefully with an explicit log line only if an external binary like `gopls` or `rust-analyzer` is absent from `PATH`.

**Blind Oracle Tests (Phase 3):**
- `c80 shape` on a multi-file TypeScript fixture returns transitive local field shapes, `importLine`, and explicit `droppedBy` when `--budget` is tight.
- `c80 shape` without `--file`/`--lang` in a polyglot (Rust + TS) fixture returns exit `2` + `error.code = "ambiguous-language"`.
- `c80 verify <file> --remediate` on a multi-file project where `other.ts` has a type error never queries `other.ts`'s coordinates inside `<file>` (either filters to `<file>` or resolves `other.ts`'s own URI and text).
- Live self-dogfooding test on `column-80` itself passes end-to-end under isolated `C80_RUNTIME_DIR`, and `npm run test:unit`, `npm run typecheck`, `npm run typecheck:cli`, and `npm run build:cli` are all green.

---

## Adversarial Review Checklist (Required Evidence Before Phase Close)

The Adversarial Review Agent must execute real commands (not just read diffs) and verify:
1. `git diff --name-only` shows **zero** changes to `src/vscode/*` and `test/blind*.test.cjs`.
2. `npm run test:unit`, `npm run typecheck`, `npm run typecheck:cli`, and `npm run build:cli` all pass with zero warnings/skips on the new tests.
3. No orphan `c80d` or child LSP processes remain after `c80 stop` or idle reap (`ps` check).
4. `.vsix` file list (or `.vscodeignore` check) excludes `dist/c80*.cjs`, `dist/tsWorker.cjs`, `esbuild.cli.mjs`, and `tsconfig.cli.json`.
5. Every failure mode tested with a real repro (stale socket after `SIGKILL`, 10-way concurrent spawn, file mutation + revert, polyglot ambiguity, multi-file diagnostic grouping).
