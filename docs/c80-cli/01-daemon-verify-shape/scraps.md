# Scraps: `c80` CLI Session 1

Defer and delegate items produced by triage. Human reviews after the session.

## Deferred

- **Alias-only shape edges** (P3 F7): `type Alias = Target; Holder { x: Alias }` renders `x: Target` but emits no `Target` def and no `droppedBy` cause. Alias chasing in `resolveCrossFileShape` is a reach change deferred past Session 1.
- **`ambiguous-symbol`** (P3 F8): `resolveTypeCursorByName` returns `undefined` for both "absent" and "multiple exact hits", so the CLI cannot distinguish them; it reports `not-found`. The protocol code exists for a future transport API that returns candidates.
- **Daemon-mediated build lock** for `c80 verify`/`tests`: zero-LSP `verify` stays direct by contract, so `ProjectPool.withBuildLock` is unused until a daemon-mediated compiler command exists.
- **Source-directory / `.git` `fs.watch` layer** (adversarial P2 finding 8). The correctness guarantee is the stat-every-query drain (tracked + queried URIs, manifest stats, git-stamp re-establish). Watchers would only reduce per-query stat cost; an unfiltered recursive watcher is the inotify/ENOSPC hazard the goal warns about. `notifyWatchedFiles` is implemented on all transports and unused until a watcher lands.
- **Manifest edited between extractor start and the first sync** is not counted as an invalidation (first-sight records the manifest). The window is milliseconds at startup; a restart heals it.
- **Live Go / C# / Python-Roslyn positive shape** was not exercised: no `gopls`/`go` on PATH and no restored .NET project. Unit + injected seams and Rust/Python/TS live paths cover the rest.
- **CsOracle per-run SARIF directory is never removed** (adversarial P1 finding 13). The `0700` `c80-cs-<uid>` directory is shared per user and harmless; deleting it after each unlink would race concurrent runs. Accepted.
- **`@types/node` is 20.19.43 while the engine floor is node 22** (goal wording asks for alignment). Typecheck passes on the APIs used; bumping needs a network install. Functionally inert.

## Delegated (human follow-up)

- **Small-model benchmark (user request 2026-12-08):** measure how the locally installed smaller models (Ollama `qwen3-coder:30b`, `qwen3.8:27b` / MLX `qwen3.8:27b-mlx`, and low-thinking variants) are impacted by the `c80` CLI versus standard CLI tooling (`rg` + file reads + raw compilers), including latency (cold/hot) for every command. Session 3 falsification subject, widened to local small models.

## Deleted (gold plating removed)
