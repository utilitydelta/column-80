# Agent notes

Read `../column-80-bots/docs/product-architecture/ARCHITECTURE.md` first (`~/work/utilitydelta/column-80-bots/docs/product-architecture/`). It is the root map; descend into `../column-80-bots/docs/product-architecture/*.md` only for the subsystem you are touching. Any change must trace to an invariant or goal named there. Sessions, living roadmaps, verification gates, constants, and supersessions live in the private dark-factory control repo `../column-80-bots` (`~/work/utilitydelta/column-80-bots`).

## Tests

- `npm run test:unit` - headless, parallel, `SKIP_LIVE=1`. Needs nothing but node. Run this by default.
- `npm test` - unit then live. Live needs ollama at `localhost:11434` with the models pulled, cargo, and the reference GPU.
- `npm run test:live` runs its files serially (`--test-concurrency=1`) in a fixed order that is part of the contract. Never reorder the list or parallelize it: latency and residency bars presume the warm serial context.
- `npm run typecheck` before committing TypeScript changes.

## Rules

- `test/blind*.test.cjs` are the frozen contract set. Never edit them to make an implementation pass; fix the implementation, or raise the contract question to the human.
- Donor repos (`prior-art/`, `~/work/utilitydelta/human-replay-vscode-extension`, `~/repos/external/*`) are read-only. Copy with attribution headers intact; never modify in place.
- `src/core/` never imports `vscode`. Decisions go core-side with a headless oracle; `src/vscode/` adapts.

## Code Navigation (`c80`)

- On multi-file tasks, unknown filepaths, large files (>500 lines), or cross-file types, prefer `c80` over `Read`/`grep`/`sed` (overrides Bash habits): locate symbols with `c80 find <Symbol...>` (or bare targets with `--lang`), batch types with `c80 shape <Type...> --lang <lang>`, orient with `c80 outline <file|dir> --match <re>` (or `--exported --depth 1`), read with `c80 body <target...> --with-imports`, or pack context with `c80 pack <file>::<fn> --with-imports`.
- On cross-file refactors, name collisions, or struct-field renames (skip on trivial 1-file unique-name edits), use `c80 callers <target...> --usages [--context <n>] [--no-tests] [--reach]` or `c80 refs <target...> [--context <n>] [--no-tests]` (includes `definitionWindow`; edit straight from verbatim windows; skip confirmation grep; check `provenZero` & inactive `#[cfg]`) instead of `grep`, and run `c80 verify <file> --remediate`.

### Session `c80` Telemetry Mechanics

- Tag subagent `c80` commands with `C80_AGENT_ID=<session>-<phase>-<step>-<role>` (for example `C80_AGENT_ID=v91-p1-l1-impl`) so `c80 stats` attributes calls cleanly per actor.
- Snapshot daemon stats atomically after each phase step and before long test runs: `c80 stats --reset --json > <session>/c80-stats/<phase>-<step>.json`.
- Record any `c80` truncation, miss, error, or raw `read_file`/`rg` fallback in `<session>/c80-friction.tsv` (`phase\tcard\trole\tcommand\toutcome\tfallback_used\tnotes`).
- At session close (or phase close), summarize `<session>/c80-stats/*.json`, `<session>/c80-friction.tsv`, and transcript audit metrics via `scripts/c80-audit.py`.
