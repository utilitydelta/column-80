# `c80` CLI Falsification Benchmark Results (Session 3 Gate)

**Date:** 2026-12-08  
**Branch / Commit:** `feat/c80-cli` (`a26668c`, plus Session 3 `verify` / `GoOracle` fixes at `e608148`)  
**Gate Verdict:** **CONDITIONAL-GO — Cleared for Capable/Frontier Agents (`shape` + `callers`); Falsified as Passive CLI Rescue for Weak 30B Local Models**

This document publishes the empirical gate required by [cli-roadmap.md](cli-roadmap.md) before committing further sessions to `c80 callers`, `c80 tests`, standalone Roslyn, or `c80 mcp`.

---

## 1. Study Design (109 Controlled Runs + Live Dogfooding)

To avoid both "toy fixture optimism" and "single-model bias", we tested `c80` across **two starkly different model tiers**, **three real offline repositories**, and **six non-leaky cross-file coding tasks** graded exclusively by independent held-out compilation and runtime test suites (never agent-written tests):

| Repo | Language | Tasks | Offline Compiler & Cache Parity |
|---|---|---|---|
| `arrow-rs-object-store` | Rust | `RS-1` (`PrefixSummary` + `conditional_overwrite`), `RS-2` (`build_throttled_store` + `bounded_range_read`) | Pre-warmed `CARGO_TARGET_DIR`, `CARGO_NET_OFFLINE=true` |
| `badger` | Go | `GO-1` (`BuildTestOptions` + `WriteEntriesBatch` + `CollectPrefixEntries`), `GO-2` (`BuildTableOptions` + `InspectTableMetrics`) | Pre-warmed Go cache, `GOPROXY=off GOWORK=off GOENV=off` |
| `column-80` | TypeScript | `TS-1` (`summarizeCrossFileShape` + `summarizeTsDiagnostics`), `TS-2` (`buildCheckReport`) | Symlinked `node_modules`, `npm run typecheck` + `typecheck:cli` |

Every run cloned a fresh temp copy of the repo, interleaved arms per repetition, used an isolated `C80_RUNTIME_DIR`, logged `c80d` cold warm-up separately (`Rust 4.1–8.2s`, `TS 0.9–1.9s`, `Go 0.6–1.0s`), stopped `c80d` prior to grading, and verified zero orphan daemon/LSP processes.

- **Tier 1 — Weak Local 30B MoE (65 runs):** `ollama/qwen3-coder:30b` (32k context, RTX 5080) via `opencode` 1.18.32 across 4 arms: Control (`A`), Raw LSP `rust-analyzer`/`gopls` (`B`), `c80` CLI (`C`), and a thin 2-tool stdio `c80` MCP shim (`D`). Tested in passive `instructions` mode (`s3-main`, 22 runs) and symmetric turn-level directed mode (`s3-dir`, 33 runs, `reps = 3`), plus 10 pilot/probe runs.
- **Tier 2 — Capable Frontier Harness (44 runs):** `gemini-4-hydrogen-medium` via `agy --print --output-format stream-json` comparing Control (`A`, `c80` masked off `PATH`) vs `c80` CLI (`C`, `.agents/skills/c80/SKILL.md`). Tested in pure passive skill mode (`agy-h2`, 36 runs, `reps = 3` across all 6 tasks), a 2-run `RS-1` probe, and active 2-line `AGENTS.md` rule mode (`agy-h2-rule`, 6 runs, `reps = 1` across all 6 tasks).
- **Live Field Validation:** Independent dogfooding by an active `agy` agent (`neon`) refactoring `SchemaLane` in `celeriant-db-v8-lead/celeriant_core/src/shard/schema.rs`.

---

## 2. Headline Results

### 2.1 Capable Model (`agy` + `gemini-4-hydrogen-medium`, 42 main runs)

`gemini-4-hydrogen-medium` passed **100% (`44/44`)** of runs in both arms, confirming that for capable agents `c80` is an **efficiency, context-budget, and zero-retry** tool rather than a pass-rate rescue.

| Regime / Arm | Runs | Pass | Skill Adopted | Med Steps | Med Wall (s) | Med Total In Tok | Med New In Tok | Med Peak Ctx Tok | Med Output Tok | Med Read Lines | Med Tools | c80 (s/v) | DblReads | CmpFails |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Arm A (Control, `agy-h2`)** | 18 | 18/18 (100%) | 0/18 | 14.0 | 59.7 | 375,734 | 54,445 | 34,698 | 5,822 | 744 | 22.0 | 0/0 | 0 | 7 |
| **Arm C (Passive Skill only, `agy-h2`)** | 18 | 18/18 (100%) | 5/18 (28%) | 13.0 | 63.0 | 340,631 | 51,615 | 32,870 | 6,016 | 703 | 20.5 | 39/4 | 4 | 5 |
| **Arm C (`AGENTS.md` Rule + Skill, `agy-h2-rule`)** | 6 | 6/6 (100%) | **6/6 (100%)** | 13.5 | 64.3 | **265,003 (-29%)** | **51,225 (-6%)** | **28,838 (-17%)** | **4,837 (-17%)** | **297 (-60%)** | **17.0 (-23%)** | 37/7 | 15 | **0** |

#### Per-Task Split (`agy` + `gemini-4-hydrogen-medium`)
| Task | Lang | Arm A Control (`n=3`) Read / Peak / TotIn / CmpFail | Arm C Passive (`n=3`) Adoption + Read / Peak / TotIn | Arm C `AGENTS.md` Rule (`n=1`) Read / Peak / TotIn / CmpFail | Key Delta (Active vs Control) |
|---|---|---|---|---|---|
| `RS-1` | Rust | `691L` / `32.2k` / `317k` / `1` | **3/3**: `271L` / `26.8k` / `277k` (`0` fail, `-11%` wall) | `194L` / `27.9k` / `285k` / `0` | **`-61%` to `-72%` reads**, `-14%` to `-17%` peak ctx, `0` fails |
| `RS-2` | Rust | `609L` / `25.9k` / `204k` / `0` | `0/3` adopted | **`21L`** / **`21.1k`** / `214k` / `0` | **`-97%` reads** (21 lines total!), `-18%` peak ctx |
| `GO-1` | Go | `909L` / `39.5k` / `450k` / `3` | `0/3` adopted | `934L` / `40.6k` / `568k` / `0` | **Lost `+26%` tokens** (`6/11` Go `shape` calls returned `not-found`) |
| `GO-2` | Go | `144L` / `18.6k` / `142k` / `3` | `2/3` (`r3`: `63L`, `0` fail) | `106L` / `19.2k` / `204k` / `0` | `-26%` reads, `0` fails, **lost `+44%` tokens** (Go `Options` miss) |
| `TS-1` | TS | `835L` / `47.5k` / `562k` / `0` | `0/3` adopted | **`613L`** / **`39.2k`** / **`463k`** / `0` | **`-27%` reads, `-17%` peak ctx, `-18%` totIn** |
| `TS-2` | TS | `962L` / `41.0k` / `488k` / `0` | `0/3` adopted | **`399L`** / **`29.8k`** / **`245k`** / `0` | **`-59%` reads, `-27%` peak ctx, `-50%` totIn, `-20%` wall** |

**Key adoption finding:** Progressive-disclosure skills alone (`.agents/skills/c80/SKILL.md`) activated in only **28% (`5/18`)** of runs on `hydrogen`. Adding a 2-line `AGENTS.md` pointer lifted activation to **100% (`6/6`)** across every language.

### 2.2 Weak Local 30B MoE (`opencode` + `ollama/qwen3-coder:30b`, 32k context)

#### Passive Drop-In (`s3-main`, 22 runs, `rep = 1` across all 6 tasks)
| Arm | Runs | Tool Adoption | Pass | Compile | Med Turns | Compactions | Med Wall (s) | Med Sum In Tok | Med Read KB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Arm A (Control) | 6 | — | 1/6 (17%) | 3/6 | 13.0 | 4 | 180.0 | 264,166 | 65.0 |
| Arm B (Raw LSP) | 4 | **0/4 (0%)** | 0/4 (0%) | 3/4 | 16.5 | 5 | 144.2 | 286,139 | 83.7 |
| Arm C (`c80` CLI) | 6 | **0/6 (0%)** | 0/6 (0%) | 4/6 | 14.5 | 2 | 123.0 | 258,443 | 30.6 |
| Arm D (`c80` MCP) | 6 | **2/6 (33%)** | 1/6 (17%) | 3/6 | 24.0 | 9 | 180.1 | 454,427 | 98.4 |

#### Symmetric Directed Strategy (`s3-dir`, 33 runs, `reps = 3` across `RS-1`, `GO-2`, `TS-1`)
| Arm | Runs | Tool Adoption | Pass | Compile | Med Turns | Compactions | Med Wall (s) | Med Sum In Tok | Med Delta Tok | Med Read KB | Tool Errs | CmpFails | c80 (s/v) | DblReads |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Arm A (Strong Control) | 9 | — | 2/9 (22%) | 4/9 | **16.0** | 8 | 174.2 | **246,461** | 34,816 | 81.8 | 2 | **8** | 0/0 | 0 |
| Arm B (Raw LSP) | 6 | 3/6 (50%) | **0/6 (0%)** | 1/6 | 24.0 | 4 | 126.8 | 446,094 | 38,977 | 51.3 | 8 (`5/7` LSP err) | 22 | 0/0 | 0 |
| Arm C (`c80` CLI) | 9 | 8/9 (89%) | 2/9 (22%) | 4/9 | 24.0 | 9 | **102.4** | 455,585 | **31,485** | 85.5 | **1** | 20 | 32/5 | **49** |
| Arm D (`c80` MCP) | 9 | **9/9 (100%)** | 2/9 (22%) | 4/9 | 19.0 | 9 | 109.7 | 296,498 | 43,530 | **58.3** | 9 | 14 | 33/10 | **25** |

- **Raw LSP (`Arm B`) lost catastrophically:** `0/10` pass across `s3-main` + `s3-dir`, `71%` schema error rate on `lsp` tool calls (`SchemaError: Missing key at ["filePath"] / ["line"]`), and `22` compile failures.
- **Large-file cross-file tasks (`RS-1`, `TS-1`):** Strong Control scored `0/6` pass (`2/6` compile); every passing run (`RS-1-armD-r3`, `TS-1-armC-r1`, plus pilot `RS-1-armC`) used `c80`.
- **CLI vs. MCP on 30B models:** Exposing the same `dist/c80.cjs` via a ~110-line stdio MCP wrapper beat bash CLI on passive adoption (`33%` vs `0%`), directed adoption (`100%` vs `89%`), `verify` usage (`2×`), double-reads (`-49%`: `25` vs `49`), read volume (`-32%`), and sum input tokens (`-35%`).

---

## 3. Root-Cause Transcript Audit: Why Confirmation Reads & Go Losses Happened

Inspecting every `c80 shape` call against subsequent `read_file` calls showed that most "double-reads" were forced by **six concrete defects in Session 1 `c80 shape`**, not model distrust:

1. **Stripped Rust `#[derive(...)]` attributes:** In both `agy-probe` and `agy-h2` `r2`, `hydrogen` opened `src/lib.rs:1735..1742` strictly to verify `#[derive(Debug, Clone, Default)]` on `PutOptions` so it could safely write `..Default::default()`. It skipped every other external Rust file (`attributes.rs`, `path/mod.rs`, `payload.rs`).
2. **Missing `:line` on `definedIn`:** `c80 shape` prints `PutOptions (rust) in .../src/lib.rs` with no line number, forcing an extra `grep` whenever the agent needs to jump to the declaration.
3. **Go duplicate-type `not-found` (`Options`, `Item`, `Iterator`):** On `badger`, `6/11` `c80 shape` calls in `GO-1` and `2/2` `Options` calls in `GO-2` exited `2` (`not-found`) even when `--file options.go` / `--file table/table.go` was passed — directly aborting `hydrogen`'s `&&` chains and causing Go to lose `+26%` to `+44%` on tokens.
4. **Go `pkg.Type` qualified names silently returned empty bodies (exit `0`):** `c80 shape table.Table --lang go`, `c80 shape table.Options --lang go`, and `c80 shape options.CompressionType --lang go` exited `0` printing only the header line and zero fields/methods.
5. **Go unexported method cap starvation + missing `const` enums:** On `WriteBatch`, `Entry`, and `Txn`, unexported helper methods consumed `MEMBER_CAP` before exported methods or struct fields; Go `const` enum blocks (`CompressionType`, `ChecksumVerificationMode`) were omitted.
6. **TypeScript string-literal union alias bug (`DropCause`) + missing `--file` disambiguation + no batching:**
   - `c80 shape DropCause` rendered `String.prototype` methods (`toString()`, `charAt()`) instead of `"depth" | "breadth" | "node" | "budget"`.
   - `c80 shape Error --lang rust --file src/lib.rs` still failed with `ambiguous-symbol` because `--file` only anchored the workspace root, not the defining file.
   - Agents naturally query 3–6 types at once; lacking multi-symbol CLI syntax (`c80 shape A B C`), shell `&&` chains abort on the first `not-found`.

---

## 4. Field Dogfooding Validation (`neon` on `celeriant-db-v8-lead`)

Independent real-world usage during a Rust refactor (`SchemaLane` in `celeriant_core/src/shard/schema.rs`) converged with the benchmark:

- **`c80 shape` is the clear winner**, plus an unplanned refactoring benefit: stacking all 31 methods of `SchemaLane` in one view immediately surfaced OOP getter/setter bloat and drove a clean trim down to `pub(super)` fields + private state.
- **`c80 verify --remediate` is secondary to native compilers** (`cargo check` / `scripts/ff.py`); `neon` caught that `verify` hid 3 unused-import/dead-code warnings under `clean:` (fixed in `e608148`).
- **`c80 callers` is the highest-value missing command:** cross-module call-site lookup (`sequencer.rs`) is where `grep` still breaks down during real Rust refactoring.

---

## 5. Gate Decision & Roadmap Impact

1. **Gate verdict: CONDITIONAL-GO.** Do **not** scuttle `feat/c80-cli`; do **not** market or optimize it as a passive drop-in rescue for weak 30B local models.
2. **Re-scope Session 2 (`session-v82/goal.md`):**
   - **Phase 1:** Fix all six audited `c80 shape` defects (`file:line`, Rust `#[derive(...)]`, Go resolution/qualified names/exported-first fields/`const` enums, TS literal unions, `--file` disambiguation, multi-symbol batching) to eliminate forced confirmation reads and turn Go from a net loss into a net win.
   - **Phase 2:** Ship headless call hierarchy + **`c80 callers <file::fn>`** (blast radius, workspace-only `--usages`, opt-in `--reach`) across Rust, Go, TypeScript, and Python.
   - **Defer `c80 tests` out of Session 2:** both live dogfooding (`scripts/ff.py`) and all 109 benchmark runs confirmed agents already prefer repo-native test runners (`cargo test`, `go test`, `npm test`, `scripts/ff.py`). Revisit only if real usage asks for `failureDigest` wrapping.
3. **Update deployment guidance (Session 4):** Pair `SKILL.md` with a 2-line `AGENTS.md` pointer (lifts `agy` adoption from `28%` -> `100%`), and keep `c80 mcp` thin (~110 lines over `c80d`) primarily for OpenCode / smaller local models.

---

## 6. Post-Session 2 Status Update (`session-v82`)

All six Section 3 `c80 shape` defects and headless `c80 callers` (Rust, Go, TypeScript/JS, Python) are now implemented on `feat/c80-cli` and verified live across `column-80`, `arrow-rs-object-store`, and `badger` (`21/21` pass in `7.09s`, `0` orphans, `0` `not-found`/empty-body regressions on `Options`, `table.Options`, `WriteBatch`, `Entry`, `Item`, `CompressionType`, `OpenTable`, `PutOptions`, `Error`, `Attributes::insert`, `DropCause`, and `walkDataShape`). The updated drop-in skill template and 2-line `AGENTS.md` pointer live in [c80-cli/SKILL-template.md](c80-cli/SKILL-template.md).

Re-running the `agy-h2-rule` Go tasks (`GO-1`, `GO-2`) to measure the post-fix Go token delta empirically is still pending; the Section 2 table above remains the unmodified Session 3 pre-fix baseline.
