# Release Post: `c80` Local LSP CLI for Coding Agents

**Target audience:** Developers running Claude Code (Opus) or AGY (Neon) on real multi-file repos who want lower token bills, cleaner context windows, faster edits, and fewer compile retries.

---

**Title:**
> Built a local LSP CLI (`c80`) so Claude Code / AGY stops burning context reading whole files: -60% lines read, -29% input tokens, -17% peak context, 0 compile retries

**Body:**

Every time Opus or Neon needs to touch a cross-file type or change a function signature, it burns 3 to 5 tool calls and 10k+ tokens reading entire source files just to check fields, `#[derive(...)]`, methods, imports, or callers. That bloats your bill, fills your context window, and triggers compaction right when you need the model sharpest.

I built **`c80`**: a ~1 MB offline local CLI backed by a warm language-server daemon (`rust-analyzer`, `gopls`, TypeScript `LanguageService`, `pyright`, zero VS Code needed). Instead of forcing the model to guess `(line, col)` LSP coordinates or read 1,500-line files, it exposes two symbol-level commands:

```bash
# 1. Exact type + nested field types + derives/enums + methods + import line (~300 tokens, ~100ms warm)
c80 shape PutOptions Entry --lang rust
c80 shape table.Options WriteBatch CompressionType --lang go

# 2. Real call-hierarchy callers across the repo (plus workspace-only --usages and opt-in --reach)
c80 callers src/core/dataShape.ts::walkDataShape --usages
```

**Why agents stop double-reading after `c80 shape`:** it returns `file:line`, Rust `#[derive(...)]`, Go exported methods + struct fields + `const` enum variants, TS literal unions, and the exact `import` line in one budgeted response.

**Why `c80 callers` beats `grep` for refactors:** it uses real LSP call hierarchy and never fakes a clean zero. `provenZero: true` is emitted only when the language server succeeded cleanly with zero errors and no truncation.

## Measured impact

Across 44 controlled frontier runs (`agy` + `gemini-4-hydrogen-medium`, plus live `neon` dogfooding) on real Rust, Go, and TypeScript repos graded by held-out compilers and test suites:

- **-60% fewer lines read** (median `297L` vs `744L`; **-97% on Rust**: 21 lines read total vs 609)
- **-29% fewer total input tokens** (**-50% on TypeScript**: `245k` vs `488k`)
- **-17% smaller peak context window** (`28.8k` vs `34.7k`)
- **-23% fewer tool calls** (`17` vs `22`)
- **0 compile failures** across active runs (vs `7/18` in Control)

*(Full disclosure: in that first benchmark pass, Go actually lost tokens because multi-package Go lookups hit `not-found` on `badger`. All 6 Go/Rust/TS edge cases are now fixed and verified live across `badger`, `arrow-rs-object-store`, and `column-80` in ~7s total; re-benchmarking Go token savings is next.)*

## One setup trick that matters even without this tool

Dropping a `SKILL.md` in your repo only triggered the CLI **28% of the time** (`5/18` runs). Adding **two lines** to `CLAUDE.md` or `AGENTS.md` pushed adoption to **100%** (`6/6`):

```markdown
- Before reading external source files for types, fields, derives, methods, or imports, run `c80 shape <TypeName...> --lang <lang>`.
- Before changing signatures or tracing callers across files, run `c80 callers <file>::<symbol> [--usages] [--reach]` and only treat 0 callers as proven when `provenZero` is true.
```

Install in two lines (Node >= 22, agents can run `c80 skill` to set themselves up):

```bash
npm i -g @utilitydelta/c80
c80 skill --install
```

Supports **Rust, Go, TypeScript/JS, and Python** today (standalone C# Roslyn and an optional thin MCP wrapper next). Runs 100% locally and offline. Happy to answer questions if anyone wants to try it on a gnarly monorepo.
