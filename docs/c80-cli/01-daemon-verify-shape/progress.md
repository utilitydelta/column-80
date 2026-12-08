# Progress: `c80` CLI Session 1

Immutable history, newest last.

## 2026-12-08T01:02:33Z — session start
- Reviewed `docs/cli-roadmap.md`, `docs/agent-cli-mcp-plan.md`, `docs/agent-cli-mcp.md`, and `goal.md`.
- Recon: `src/core/` has 128 modules and zero `vscode` imports; `test/` has 679 tests; `test:unit` is `SKIP_LIVE=1 node --test`.
- Toolchain: node v24.18.0, cargo/rust-analyzer present, dotnet present, `gopls`/`go` absent.
- Live fixtures chosen: `~/work/celeriant/celeriant-db` (Rust, warm target) and this repo (TS).
- Started Phase 1: blind oracle tests via `opencode run --auto`.

## 2026-12-08T01:20:00Z — Phase 1 implementation + blind suite green
- Blind oracle authored `test/c80p1-core-oracles.test.cjs` and `test/c80p1-verify-cli.test.cjs` (15 tests).
- Added `tsconfig.cli.json`, `esbuild.cli.mjs`, `npm run build:cli`, `npm run typecheck:cli`, `bin.c80`, `.vscodeignore` entries.
- Added `src/cli/protocol.ts`, `language.ts`, `commands/verify.ts`, `c80.ts`.
- Core fixes: `invalidateCoverageCache`, cargo `CARGO_NET_OFFLINE` at spawn seam + `catalog.ts`, `CsOracle.sarifRunId`, PyOracle workspace folders wired in the CLI.
- `typecheck:cli`, `typecheck`, `build:cli` green; all 15 Phase 1 blind tests pass.
- Full `test:unit`: 15,274 pass, 1 fail — `test/blind-v67-p0-kill.test.cjs` reads Linux-only `/proc/sys/kernel/pid_max` and cannot run on macOS. Pre-existing, frozen `blind*` file, untouched by this session.
- Correction (user): opencode is the independent dogfooding harness, not the implementation-loop sub-agent runner. Adversarial review moves to a native fresh-context sub-agent.
- Added timing: `meta.coldStartMs` (performance.timeOrigin) + `meta.queryMs`, and `scripts/c80-bench.mjs` (`npm run bench:c80`).
- Phase 1 latency (cold/hot): TS `tsc` ~1.43s query, ~12-25ms CLI start; Rust warm `cargo` ~92-103ms query, ~12-15ms CLI start. Results in `bench-p1-ts.json` / `bench-p1-rust.json`.
- Live Rust dogfood note: `celeriant_memcache` fails to compile in this environment (glommio), so the Rust baseline uses `celeriant_msg` (clean).

## 2026-12-08T02:05:00Z — Phase 1 adversarial triage complete
- Native adversarial sub-agent found 13 issues (3 major, 7 minor, 3 nit). Triage: Do 1-12, Defer 13.
- Fixed: missing-TS-toolchain now `toolchain-missing`/exit 2; span-less diagnostics no longer claim `inTargetFile` (0/0 = unlocated); `--remediate` refuses honestly until P3; added `scripts/check-cli-isolation.mjs` wired into `typecheck:cli` (catches type-only vscode imports); failed-with-no-diagnostic uses `internal` unless toolchain-shaped; error diagnostics override a green exit; benchmark harness cold/hot + status rollups + nonzero exit on total failure; coverage cache keys/invalidations canonicalized through realpath; `status --json` names itself; marker-less Python resolves from the file's own dir; `--wait-ready` validates a numeric value.
- Regenerated bench artifacts with true `performance.timeOrigin` cold start.
- 20/20 Phase 1 c80 tests pass; full unit suite 15,279 pass, 1 pre-existing macOS-only failure.
- Phase 1 closed. Starting Phase 2 blind oracle.

## 2026-12-08T02:25:00Z — Phase 2 implementation (daemon core) in progress
- Blind oracle wrote `test/c80p2-daemon.test.cjs` + `test/c80p2-disksync.test.cjs`; a transport implementer sub-agent is landing the `src/core` transport fixes in parallel.
- Built `src/cli/paths.ts` (0700 runtime dir, sha256-16 socket, realpath), `protocol.ts` wire types, `projectPool.ts` (extractor keying, RW lock, build mutex, solutions), `diskSync.ts` (stat-first sync + manifest invalidation), `tsWorker.ts` + `tsWorkerClient.ts` (worker_threads TS host, solution-style tsconfig), `c80d.ts` (lockdir + connect-probe lifecycle, idle reap, NDJSON), `daemonClient.ts`, `commands/daemon.ts`, and wired `warm`/`status`/`stop` into `c80.ts`.
- Known pending: `TsLsExtractor` needs disk-version-aware `getScriptVersion` (a non-overlaid disk edit must invalidate the program) and the shared `ensureOpen`/`closeDocument`/`trackedUris` surface from the transport agent.

## 2026-12-08T03:15:00Z — Phase 2 complete
- Transport sub-agent landed: `pathToFileURL` (ra/cs/py), `trackedUris`/`ensureOpen`/`closeDocument`/`notifyWatchedFiles` on all four stdio transports, PyLsp stub-skip + startup `.py` + `require.resolve("pyright/package.json")`, RaLsp `cargo.targetDir` + quiet-window `whenReady`.
- Added to `TsLsExtractor`: the same document surface, mtime/size/hash-aware `getScriptVersion`, and a re-parsed `getScriptFileNames` so files created after startup are visible.
- Phase 2 blind suites: daemon 8 pass/1 honest skip, disksync 7/7, transports 11/11. Fixed a first-sight disk-sync reconciliation bug found during integration.
- Adversarial review (native sub-agent) found 10 issues. All triaged: fixed lock ownership (pid token + grace window; no double-listen), realpath pool keys, content-hash tiebreak, dynamic file list, worker crash/timeout replacement, stop cleanup of stale artifacts, long-`C80_RUNTIME_DIR` shortening, git-stamp-driven re-sync, bounded monorepo warm scan, and bench isolation/cleanup. All 10 evidence tests now pass.
- Full `test:unit`: 15,314 pass, 371 skipped, 1 pre-existing macOS-only failure.
- Timing (isolated runtime dir): `warm` cold ~102ms/hot ~30-35ms (CLI start ~14ms), `status` ~29-43ms, `stop` ~31ms.
- Phase 2 closed. Starting Phase 3 blind oracle for `shape` + `verify --remediate` + dogfooding.

## 2026-12-08T04:05:00Z — Phase 3 implementation + blind suite green
- `src/cli/shapeCore.ts`: name-first root cursor → `resolveCrossFileShape` → `walkDataShape` → `importLineFor`; method signatures appended to `block`; CLI-only TS field fallback (quickinfo has no body; fields live on the member list).
- Daemon methods `shape`/`qualify`; TS worker runs the same pipeline inside the Language Service thread (solution-style projects included).
- `c80 shape`: `--file`/`--lang` addressing, polyglot `ambiguous-language` refusal, `--budget` with honest `droppedBy`, unknown-type refusal.
- `c80 verify --remediate`: target-file-only diagnostics, `classifyHallucination` class, compiler-rendered payload, optional daemon `qualifyImport` fix; other-file coordinates are never fed into the target cursor.
- Phase 3 blind suite: 11/11 pass (shape 4, remediate 2, dogfood 2, surfaces).
- Full `typecheck`, `typecheck:cli`, `test:unit`: only the pre-existing macOS-only failure.
- Timing: `shape` cold 763ms → hot 57ms (query 25ms); `verify --remediate` cold 693ms → hot 393ms (tsc ~360ms).
- Adversarial review launched.

## 2026-12-08T04:45:00Z — Phase 3 complete
- Adversarial review (native sub-agent) found 10 issues. Triaged: Do F1-F6, F9, F10; Defer F7 (alias-only edges) and F8 (ambiguous-symbol cannot be distinguished by the transport API).
- Fixed: TS defs now synthesize real interface bodies from the member list (quickinfo is bodyless) and only callable members render under `Methods`; same-file targets emit no self-import; when the budget drops every def the block is empty (no un-budgeted member leak); `--no-wait` returns `error.code:"warming"`/exit 2 on a cold extractor and default `--wait-ready` gates every daemon query on indexing; `.tsx`/`.jsx` resolve the nearest tsconfig; Rust shape implemented via an additive `workspace/symbol` resolver and a crate-root consumer import; C# shape refuses `unsupported-language`; shape `--wait-ready` validates and `--lang` scans nested manifests.
- Cross-test isolation: daemons are spawned with cwd=dist and a relative entry so a process-table scan for one root cannot match a daemon serving another.
- All Phase 3 suites green: 75 c80 tests (74 pass, 1 intentional skip), including all 8 adversarial evidence tests.
- Final timings: `shape` cold 741ms → hot ~57ms (query 25-28ms); `verify --remediate` cold 674ms → hot ~396ms (tsc ~365ms).
- Full `test:unit`: 15,3xx pass, 371 skipped, 1 pre-existing macOS-only failure (`blind-v67-p0-kill`, Linux `/proc`). `typecheck`, `typecheck:cli`, `build:cli`, `build` green.
- Session 1 complete.

