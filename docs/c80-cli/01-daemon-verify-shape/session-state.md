# Session State: `c80` CLI Session 1

Current build state. Mutable; `progress.md` is the immutable history.

## Decision log

- **Oracle harness:** `opencode run --auto` is the **independent agent harness/oracle that exercises the built CLI** (dogfooding + transcript/timing measurement), NOT the implementation-loop's sub-agents. The blind-oracle and adversarial-review roles run as fresh-context native sub-agents. The Phase 1 blind suite was initially authored through opencode before this correction; it is now a fixed contract file, which is acceptable for a blind artifact.
- **Timing:** every command reports `meta.coldStartMs` (process spawn + bundle load + parse, from `performance.timeOrigin`) and `meta.queryMs` (toolchain/LSP work). `scripts/c80-bench.mjs` (`npm run bench:c80`) measures wall/coldStart/query across N runs and labels run 1 cold, 2..N hot. Phase 1 numbers: `bench-p1-ts.json` (TS tsc ~1.43s query) and `bench-p1-rust.json` (warm cargo ~92-103ms query, ~12-15ms CLI cold start).
- **Live oracles used for dogfooding:** `~/work/celeriant/celeriant-db` (Rust workspace, warm 21G `target/`) and this repo `column-80` (TypeScript). Go toolchain is absent on this host (`gopls`, `go` not on PATH) so Go paths are unit-tested and skip live.
- **C# SARIF concurrency seam (new, additive):** `CsOracleDeps.sarifRunId?: string` (also threaded through `OracleDeps`). Absent keeps the existing deterministic per-crateRoot path (frozen blind test `blind-v10-csoracle`). Present yields `<tmpdir>/column80-cs-<hash>-<runId>.sarif`, so concurrent `c80 verify` processes never clobber each other. The CLI generates one run id per process.
- **Session folder:** `docs/c80-cli/01-daemon-verify-shape/` (goal.md already lives here). No move needed; state files added beside it.

## Phase plan

| Phase | Scope | Status |
|---|---|---|
| P1 | Pure-Node build (`tsconfig.cli.json`, `esbuild.cli.mjs`, scripts, `.vscodeignore`, `bin`), core oracle fixes (CsOracle unique SARIF, `invalidateCoverageCache`, `CARGO_NET_OFFLINE`, PyOracle workspaceFolders), zero-LSP `c80 verify` across 5 oracles | **Complete** (blind 15 + adv 2 + isolation 3 green; adversarial triage done) |
| P2 | `c80d` daemon + protocol + projectPool + tsWorker + diskSync + headless transport fixes + `warm`/`status`/`stop` | **Complete** (blind 9+7+11 green; adversarial 10 findings triaged, 10 evidence tests green) |
| P3 | `c80 shape`, per-file `c80 verify --remediate`, live self-dogfooding against column-80 + celeriant-db | **Complete** (blind 11 + adversarial 8 green; triage done) |

## Final decisions and known limits

- **Rust shape** uses an additive `RaLspExtractor.resolveTypeCursorByName` (`workspace/symbol`, exact-name type kinds, workspace locations preferred over cargo-registry/rustlib). The product's editor path is unchanged.
- **TS quickinfo has no body**; the CLI hooks synthesize the def from the resolved member list and treat only parameter-list lines as methods. This is confined to the CLI, not the extension path.
- **Build lock:** `c80 verify` stays direct/zero-LSP by contract, so the daemon's per-root build mutex is unused until a daemon-mediated verify/test command exists (P3 remediation only borrows the LSP for `qualify`).
- **C# shape** is out of scope for Session 1 (standalone Roslyn is Session 4); `shape --file foo.cs` refuses `unsupported-language`.
- **Alias-only edges** (`type A = B` used as a field type) are not walked; the rendered field names `B` but `B`'s def is not emitted and no bound claims it. Deferred.
- **Duplicate type names** resolve to `not-found`, not `ambiguous-symbol`: the transports' `resolveTypeCursorByName` collapses "absent" and "ambiguous" to `undefined`. Deferred.
- **`--no-wait`** returns `{error.code:"warming"}` exit 2 on a cold extractor; default `--wait-ready` is 45s. `verify`'s `--wait-ready`/`--no-wait` are accepted and inert (zero-LSP by design).

## Phase 2 plan (read-only recon done; implementation starts after P1 triage)

- `protocol.ts`: NDJSON request `{id, method, params}` / response `{id, ok, result?, error?, meta}`; methods `ping`, `warm`, `status`, `stop`, plus extractor ops (`open`, `applyEdit`, `close`, `symbols`, `resolveType`).
- `c80d.ts`: `net` UNIX socket (Windows named pipe); canonical `realpathSync(repoRoot)`; `sha256` 16-hex name; `C80_RUNTIME_DIR ?? ${tmp}/c80-${uid}` at `0700`, socket `0600`; atomic `mkdirSync(lockDir)` + connect-probe stale recovery; idle reap `C80_IDLE_MS` (default 900000) disposing via `signalChild` and unlinking socket+lock.
- `projectPool.ts`: key `(languageProjectRoot, languageId)`; rust outermost `[workspace]` Cargo.toml, TS nearest tsconfig (solution refs), Go nearest go.mod, Python nearest pyproject/pyrightconfig else repo root. `RaLspExtractor` init `{ cargo: { buildScripts: { enable: true }, targetDir: true }, procMacro: { enable: true } }`; `TsLsExtractor` inside `tsWorker`; Python with venv interpreter.
- Locks: per-extractor RW lock (shared queries, exclusive diskSync); per-project-root build mutex (cargo/dotnet/go test) that never blocks LSP reads.
- `tsWorker.ts`: `worker_threads` host for `TsLsExtractor`; solution-style tsconfig; `closeDocument`.
- `diskSync.ts`: stat tracked URIs + queried target (`mtimeMs`+`size`, hash tiebreak); watch source dirs skipping `node_modules/target/.venv/.git/objects/bin/obj/dist`; watch `.git/HEAD`+`.git/index`; manifest edits -> `invalidateCoverageCache` + pool refresh/restart.
- Transport fixes: `pathToFileURL` in ra/cs/py; shared `trackedUris`/`ensureOpen`/`closeDocument`/`notifyWatchedFiles` on ra/go/py/cs; PyLsp stub stall + startup `.py` + `require.resolve("pyright/package.json")`; RaLsp `whenReady` quiet-window fallback.
- `c80 warm|status|stop` wire to the daemon; `c80 status` spawns nothing when stopped.

## Phase 3 plan (design fixed; implementation after P2 triage)

- **`src/cli/shapeCore.ts` (new):** pure `shapeWithExtractor(extractor, languageId, typeName, targetFile, budget, projectRoot)`:
  - resolve root cursor via `extractor.resolveTypeCursorByName` (Rust gets a workspace/symbol implementation);
  - `resolveCrossFileShape(extractor, cursor, {D_MAX:2,N_MAX:12}, openFile, shapeHooksFor(languageId), typeName)`;
  - `walkDataShape(typeName, toResolveStruct(shape, hooks), {D_MAX:2,B_MAX:4,N_MAX:6,TOK_MAX:walkTokMaxFor(budget)})`;
  - `importLineFor(languageId, {name,kind:5,kindScheme:"lsp",path:definedIn}, targetFile ?? definedIn, {fileExists,readFile,workspaceRoot})`;
  - returns `{typeName,languageId,definedIn,importLine,defs,block,dropped,droppedBy,macroGenerated}`.
- **TS shape runs in `tsWorker`** (the Language Service lives there): `TsHost.shape()` tries each referenced project, forwards the same `shapeWithExtractor`. `StdioHandle.shape()` runs it in-daemon. Daemon method `shape` params `{projectRoot,languageId,typeName,targetFile?,budget?}`.
- **`c80 shape`** resolves the language: `--file` gives languageId + projectRoot; `--lang` + repo scan; polyglot with neither ⇒ `ambiguous-language` exit 2 (naming candidates). Result envelope as the goal contract.
- **`c80 verify --remediate`:** oracle diagnostics filtered to `inTargetFile`; each gets `classifyHallucination` (kind → `hallucinationClass`), `payload` = the compiler's own `rendered` text, and an optional deterministic `qualifyEdit` from the daemon's `qualifyImport` at that diagnostic's cursor (target file only, never another file's coordinates).
- **Dogfood:** `verify src/core/extraction.ts --json` clean; `shape SurfaceExtractor --file src/core/extraction.ts --json`; Rust `celeriant_msg` verify clean; explicit skip line for absent `gopls`/`go`.
- **Timing:** bench `shape` cold/warm (first query warms LSP/TS program) and `verify --remediate`; keep `meta.coldStartMs`/`queryMs` on every command.

## Phase 1 tasks

- [ ] Blind oracle tests authored via opencode (`test/c80p1-*.test.cjs`)
- [ ] `tsconfig.cli.json`, `esbuild.cli.mjs`, `npm run build:cli`, `npm run typecheck:cli`, `bin.c80`, `.vscodeignore`
- [ ] `src/cli/c80.ts` arg parsing + `verify` command + JSON envelope + exit codes
- [ ] `src/cli/commands/verify.ts` wiring all 5 oracles
- [ ] `CsOracle` per-run SARIF path
- [ ] `invalidateCoverageCache(root?)` export
- [ ] `CARGO_NET_OFFLINE=true` in RustOracle + `catalog.ts`
- [ ] `PyOracle` `workspaceFolders`
- [ ] Adversarial review via opencode
- [ ] Triage + `scraps.md`

## Open questions / risks

- `src/core` currently has zero `vscode` imports (verified by grep); CLI tsconfig can compile it directly.
- `~/.cargo/registry` must stay offline: add `CARGO_NET_OFFLINE=true` without breaking existing oracle tests that pin `CheckCommand` shape (they pin args, not env, for Rust).
