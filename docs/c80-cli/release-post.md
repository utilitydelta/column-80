# Release Post: `c80` `v0.5.0` Local LSP CLI for Coding Agents

**Target audience:** Developers running Claude Code, AGY, Codex, or OpenCode on real multi-file repos who want lower token bills, cleaner context windows, faster edits, and compiler-backed refactors without MCP schema bloat or multi-hundred-MB index files.

---

**Title:**
> Built a local LSP CLI (`c80 v0.5.0`) so coding agents stop burning context reading whole files: -73% lines read vs vanilla, -17% peak context vs 5 code-nav competitors, 0 B disk index

**Body:**

Every time a frontier coding agent touches a cross-file type, renames a struct field, or changes a function signature, it burns 3 to 10 tool calls reading giant source files just to check fields, `#[derive(...)]`, visibility, imports, or callers. Pre-indexed AST and graph tools promise to fix that, then go stale on your first uncommitted edit, burn up to 423 MB on disk, and quietly guess thousands of edges when names collide across modules.

I built **`c80`** (`v0.5.0`, Apache-2.0): a ~530 KB offline Node CLI backed by a warm local language-server daemon (`rust-analyzer`, `gopls`, TypeScript `LanguageService`, `pyright`, and standalone C# Roslyn, zero VS Code needed, zero telemetry, `0 B` of persistent index files on disk). Instead of forcing the model to guess `(line, col)` LSP coordinates or pay MCP schema rent on every turn, it exposes symbol-level navigation and compiler verification over plain CLI commands:

```bash
# 1. File skeleton (shell-safe 2000-token compaction, preserves Rust `pub use` & TS `export ... from` barrels)
c80 outline src/shard/mod.rs --exported --depth 1

# 2. Batched symbol bodies (verbatim indentation, optional --with-imports, --context, --raw, Rust #[cfg] arms & macros)
c80 body src/shard/protocol.rs::ShardSnapshot src/primitives/monotonic_seq.rs::LogSegmentSeq --with-imports

# 3. Cross-file transitive type shapes (deduplicated across batches under 10 KB, Rust derives/visibility/cross-module impls, Go const enums, TS unions)
c80 shape ShardSnapshot ShardStatus Refusal ReplicatedRefusal --lang rs

# 4. Real LSP call hierarchy & workspace field/symbol refs (verbatim auto-extending windows + inactive Rust #[cfg(feature)] warnings + honest provenZero)
c80 callers src/shard/sequencer.rs::ShardCore::admit_writes --usages --context 3
c80 refs table/table.go::Options::BloomFalsePositive

# 5. One-shot budgeted working set + offline compiler verification with API surface remediation
c80 pack src/util.rs::coalesce_ranges --with-imports
c80 verify src/util.rs --remediate
```

**Why agents stop double-reading:** `c80 shape` returns `file:line`, fields, transitive nested types (deduplicated once per batch), Rust `#[derive(...)]` + method visibility + same-crate cross-module inherent `impl`s, Go `const` enum variants, TS literal unions, and the exact `import` line in one `<10 KB` call. `c80 callers --usages` and `c80 refs` emit exact on-disk indentation (zero dedenting) and auto-extend multi-line calls and `match`/struct blocks through their closing `)` or `}`.

**Why `c80` beats static AST/graph indexers on real refactors:** `c80d` syncs uncommitted edits in `45 ms` with `0 B` on disk, resolves external dependencies (`~/.cargo/registry/src/`, Go modules, `node_modules`, `.venv`, Roslyn assemblies), and never fakes a clean zero. `provenZero: true` is emitted only when the compiler-grade language server succeeded with zero errors and no truncation. On Rust workspaces with optional Cargo `[features]`, `v0.5.0` also scans inactive `#[cfg(feature = "...")]` blocks without turning on conflicting `--all-features`, surfacing feature-gated call and reference sites in `inactiveCfgCandidates` and forcing `provenZero: false`.

## Measured impact (all offline, held-out compiler & test graded)

Across controlled `agy` + `gemini-4-hydrogen-medium` benchmarks on four real repos (`arrow-rs-object-store`, `badger`, `column-80`, and 62k-LOC `celeriant-db-v8-lead`):

- **vs vanilla agent (`v0.2.0`, 48 controlled runs across 12 tasks):** `24/24` held-out pass, **-72.7% median read lines** (`168L` vs `615L`), **-23.5% median input tokens**, **-21.7% steps**, **-18.2% peak context**, **-17.8% wall time**.
- **Head-to-head vs 4 open-source CLI competitors (`v0.2.0` vs `ast-grep 0.51.3`, `probe 0.6.0`, `codanna 0.18.0`, `gitnexus 1.6.12`, 30 runs + 8 deterministic probes):** won 7 of 8 semantic/freshness probes, lowest peak context of all 6 arms (`27.6k` vs `32.2k-34.9k`), lowest lines read (`175L` vs `255L-487L`), and `0.0%` tool error rate (vs `20.0%` `ast-grep`, `27.8%` `codanna`).
- **Compounded gains in `v0.3.0` -> `v0.4.0` -> `v0.5.0` (34 additional controlled runs on the same harness):**
  - **`v0.3.0` (shell-safe `outline` + `pack`):** eliminated `outline` >10 KB shell truncations (`56%` -> `0/8`), cutting `CEL-3` tokens `-16.3%` and `GO-3` `-34.9%` (`0L` read).
  - **`v0.4.0` (`c80 refs` + verbatim windows):** **-27.6% mean / -34.9% median input tokens**, **-37.0% read lines**, **-71.4% greps** vs `v0.3.0`; on `GO-REF-1`, agents edited 6 of 7 files straight from `c80 refs` with zero `read_file` calls (`-48.6%` tokens, `-92.6%` read lines).
  - **`v0.5.0` (inactive Cargo feature honesty + batched `shape` dedupe + auto-extending windows):** **6/6 (`100%`) held-out pass** vs `5/6` on `v0.4.0` (catching the inactive `#[cfg(feature = "plant-f4i-copied-unreplicated")]` call site that failed `v0.4.0`), another **-10.4% mean / -11.4% median input tokens**, **-46.1% read lines**, **-50% `>10 KB` shell truncations** (7-type batched `shape` fell `21,769 B` -> `6,841 B`), `-62.5%` read lines on `CEL-REF-1`, and the first zero-read `RS-3` run (`0L` read).

*(Full disclosure: cold Rust and C# LSP startup still takes 7-13s once per 30-minute daemon window, whereas `ast-grep` and `probe` start in ~17 ms. `c80` is read-only by design; pair it with `ast-grep --rewrite` when you want bulk syntactic rewrites. We also have not re-run the 6-arm competitor sweep on `v0.5.0` yet, so head-to-head competitor numbers above are strictly the `v0.2.0` sweep plus the paired `v0.3.0`-`v0.5.0` progression.)*

## One setup trick that matters even without this tool

Dropping a `SKILL.md` in your repo only triggered the CLI **28% of the time** (`5/18` runs; `SKILL.md` read rate stayed under 10% across later suites). Adding **two lines** to `CLAUDE.md` or `AGENTS.md` pushed adoption to **100%**:

```markdown
- Before full-file reads, inspect types first with `c80 shape <TypeName...> --lang <lang>` (`--file <path>` or Go `pkg.Type` on collisions), orient with `c80 outline <file...> --exported --depth 1` (keep default budget on large files), batch symbol reads with `c80 body <file>::<sym...> [--with-imports] [--context <n>]`, or pull editing context with `c80 pack <file>::<fn> [--with-imports]`.
- Before refactoring signatures or tracing callers/fields, run `c80 callers <file>::<sym...> --usages [--context <n>] [--no-tests] [--reach]` or `c80 refs <file>::<Type>::<field|sym...> [--context <n>] [--no-tests]` (edit straight from verbatim windows; skip grep when clean; check `provenZero` & inactive `#[cfg]` warnings), and check edits with `c80 verify <file> --remediate`.
```

Install in two lines (Node >= 22, agents can run `c80 skill` to configure themselves):

```bash
npm i -g @utilitydelta/c80
c80 skill --install
```

Supports **Rust, Go, TypeScript/JS, Python, and C# (standalone Roslyn)** today. 100% local, offline, Apache-2.0, zero telemetry, zero disk index. Happy to answer questions or hear how it holds up on your worst monorepo.
