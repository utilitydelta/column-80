# `c80` CLI Empirical Benchmark Results (Session 3 Gate through `v0.5.0`)

**Updated:** 2026-12-12 (initial Session 3 gate published 2026-12-08)  
**Latest Production Release Benchmarked:** `c80 v0.5.0` (`b169ff9`)  
**Current Verdict:** **CLEARED: `#1` Across All 6 Arms on Tokens (`-14.5%` vs Control + `rg`, `-10.9%` to `-26.9%` vs Competitors) and File Reads (`-76.0%`, `82L` vs `341L`) on Frontier Agents; Still Not a Passive CLI Rescue for Weak 30B Local Models**

> **Reading guide:** Sections 1–5 preserve the unmodified Session 3 falsification gate (`109` runs on Session 1 `c80`, `a26668c`, before the Go fixes and `callers`/`outline`/`body`/`refs` shipped). Skip straight to [Section 7](#7-longitudinal-release-progression-v020-to-v050-and-72-run-competitor-sweep) for current `c80 v0.5.0` production numbers and the 72-run 6-arm head-to-head sweep. Full competitor architecture dossiers, 11-probe ground-truth tables, and transcript forensics live in [cli-competitor-research.md](cli-competitor-research.md).

This document records the empirical gates required by [cli-roadmap.md](cli-roadmap.md) across **461 controlled agent runs** (`109` Session 3 gate + `48` `v0.2.0` + `30` `v0.2.0` competitor + `34` `v0.3.0`-`v0.5.0` before/after + `216` `v0.5.0` 6-arm sweeps across `agy`, `Haiku 5.5`, and `Opus 5.5` + `24` `v0.5.0` real backend feature-PR runs across Rust, Go, and C#) plus a controlled `Opus 5.5` multi-file refactor A/B (`celeriant-db-v8-lead` `5add62a`) and overnight real-world production refactoring A/B data (`celeriant-db-bots` `session-v115`).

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

All six Section 3 `c80 shape` defects and headless `c80 callers` (Rust, Go, TypeScript/JS, Python) shipped on `main` (`d84f16b`, `c80-v0.1.0`) and verified live across `column-80`, `arrow-rs-object-store`, and `badger` (`21/21` pass in `7.09s`, `0` orphans, `0` `not-found`/empty-body regressions on `Options`, `table.Options`, `WriteBatch`, `Entry`, `Item`, `CompressionType`, `OpenTable`, `PutOptions`, `Error`, `Attributes::insert`, `DropCause`, and `walkDataShape`). The updated drop-in skill template and 2-line `AGENTS.md` pointer live in [c80-cli/SKILL-template.md](c80-cli/SKILL-template.md).

The pending Go re-benchmark was subsequently completed across `v0.2.0` through `v0.5.0` (Section 7 below), turning Go from Session 1's worst regression (`+26%` to `+44%` tokens) into `c80`'s strongest wins (`-26.1%` tokens / `0L` read on `GO-3`; `-34.1%` tokens / `-93.0%` read lines on `GO-REF-1`). Sections 1–5 above remain unmodified as the historical Session 3 baseline.

---

## 7. Longitudinal Release Progression (v0.2.0 to v0.5.0) and 72-Run Competitor Sweep

Every controlled study below ran offline on `agy` + `gemini-4-hydrogen-medium` against disposable clones of real repositories (`arrow-rs-object-store`, `badger`, `column-80`, and `celeriant-db-v8-lead`), graded exclusively by independent held-out compilers and test suites with zero lingering daemon or LSP processes.

### 7.1 Release-by-Release Ledger (`461` Controlled Runs + Production A/B)

| Suite / Release | Runs | Scope & Baseline | Pass Rate | Headline Measured Result |
|---|---:|---|---:|---|
| **Session 3 Gate** (`a26668c`, Sec 1–5 above) | 109 | `65` local 30B (`qwen3-coder:30b`) + `44` frontier (`hydrogen`), `shape` + `verify` only | `44/44` frontier; `2/9` 30B | Pointer lifted adoption `28%` -> `100%`; frontier `-60%` reads, `-29%` tokens, `0` cmpFails; Go lost `+26%` to `+44%` due to 6 `shape` bugs |
| **`v0.2.0`** (`session-v83`) | 48 | `12` tasks × `2` arms (Control vs `c80 v0.2.0`) × `2` reps (`outline`, `body`, `pack`, `callers`, Go fixes) | `48/48` (`100%`) | **`-72.7%` median read lines** (`168L` vs `615L`), **`-23.5%` median input tokens**, `-21.7%` steps, `-18.2%` peak ctx, `-17.8%` wall |
| **`v0.2.0` 6-Arm Sweep** (`session-v86`) | 30 | `5` tasks × `6` arms (`n=1`) vs `ast-grep`, `probe`, `codanna`, `gitnexus` | `30/30` (`100%`) | `#1` peak ctx (`27.6k`, `-17.3%`), `#1` reads (`175L`, `-43.5%`), `0%` tool errors; exposed `74.6 KB` `outline` cap loss on `CEL-3` (`+41.8%`) |
| **`v0.3.0`** (`session-v85`) | 10 | `5` problem tasks (`CEL-3`, `GO-1`, `GO-3`, `TS-1`, `TS-2`), `v0.2.0` -> `v0.3.0` | `10/10` (`100%`) | `0/8` `outline` >10 KB truncations (down from `56%`); `CEL-3` `-16.3%` tokens; `GO-3` `-34.9%` tokens (`0L` read); mean `-6.6%` vs `v0.2.0` |
| **`v0.4.0`** (`session-v87`) | 12 | `3` refactor tasks (`CEL-REF-1`, `RS-3`, `GO-REF-1`) × `2` reps (`v0.3.0` vs `v0.4.0`) | `11/12` (`v0.4` `5/6`) | **`-27.6%` mean / `-34.9%` median tokens**, `-37.0%` reads, `-71.4%` greps; `GO-REF-1` `-48.6%` tokens / `-92.6%` reads; exposed 1 inactive Rust `#[cfg]` miss |
| **`v0.5.0` Hardening** (`session-v88`) | 12 | `3` tasks (`CEL-REF-1`, `RS-3`, `CEL-BARREL-1`) × `2` reps (`v0.4.0` vs `v0.5.0`) | `11/12` (**`v0.5` `6/6`**) | Closed inactive Rust `#[cfg]` miss (`2/2` `CEL-REF-1` pass), **`-10.4%` mean / `-11.4%` median tokens**, `-46.1%` reads, 7-type `shape` `21.8 KB` -> `6.8 KB`, first `0L` `RS-3` run |
| **`v0.5.0` 6-Arm Sweep (`agy`)** (`session-v89`) | **72** | `6` balanced tasks × `6` arms × `2` reps (`gemini-4-hydrogen-medium`, real `rg 15.0.0`, identical `verifyCmd`) | **`72/72` (`100%`)** | **`#1` tokens (`-14.5%` geom vs Control, `-10.9%` to `-26.9%` vs competitors), `#1` reads (`82L`, `-76.0%`), `#1` peak ctx (`24.1k`), `0/36` tool errors** |
| **`v0.5.0` 6-Arm Sweep (`Claude Code` + `Haiku 5.5`)** (`session-v89`) | **72** | Same `6` tasks × `6` arms × `2` reps on `Claude Code 2.1.346` + `claude-haiku-5-5` (native `CLAUDE.md` + `.claude/skills/`) | **`72/72` (`100%`)** | Control (`Bash` `grep` + `sed -n`) `#1` (`163k`, `$0.0070`); all 5 tools lost overall (`+6%` to `+28%`); `c80` only tool negative when adopted (`-2.3%`, `n=6`), `#1` on `GO-3` (`-17.9%`) & `GO-REF-1` (`-4.7%`), `10-0-2` vs `gitnexus` |
| **`v0.5.0` 6-Arm Sweep (`Claude Code` + `Opus 5.5`)** (`session-v89`) | **72** | Same `6` tasks × `6` arms × `2` reps on `Claude Code 2.1.346` + `claude-opus-5-5` (`$11.94` total list USD) | **`72/72` (`100%`)** | `0` code `Read` calls across all 72 runs (`271` `Bash` calls); all 4 competitors had **`0/12` adoption (`0` calls)**; `c80` was the **only** tool invoked (`4/12`, `5/5` ok), cutting `RS-1` **`-19.8%`** (`-1` turn both reps), **`-9.1%`** on adopted runs, `-3.4%` overall (`p=0.850`), lowest mean USD (`$0.1622` vs `$0.1636` Control) |
| **`v0.5.0` Real Backend Feature-PR Suite (`agy` + `Opus 5.5`)** (`session-v90`) | **24** | `3` real 2-6 min backend PRs (`Rust` `celeriant` `33ea771`, `Go` `defradb` `#4218`, `C#` `KurrentDB` `#5678`) × `2` arms (`rg` vs `c80` w/ calibrated pointer) × `2` harnesses × `2` reps, 1-commit orphan snapshots, tool-neutral prompts | `19/24` (`16/16` Go/C#; `3/8` Rust `role` test) | **`agy` (`4/6` adopted, `19/19` ok):** `-11.0%` fresh input (`p=0.094`), `-6.8%` warm wall (`272.1s -> 253.0s`), `+0.5%` peak ctx; on `RUST-TRUNC` (`2/2` adopted) **`-18.4%` fresh input, `-16.5%` warm wall (`-59.4s`), `-37%` turns**. **`Opus 5.5` (`0/6` organic adoption, `$15.04` total):** ignored `CLAUDE.md` completely without a user-prompt cue, turning Arm C into an A/A placebo (`-7.0%` USD / `-12.2%` wall from noise, `p=0.563`) |
| **`Opus 5.5` Prompt-Cued Refactor A/B** (`celeriant` `5add62a`) | 2 | Multi-file `replication_dispatch.rs` extraction from 5,000L `sequencer.rs` (same `CLAUDE.md` + parenthetical tooling cue in prompt) | `2/2` (`100%`, 9 suites + `no_std`) | Opus invoked `c80` `3/3` times (`145 ms`, `0` errors) and cut **actual billed USD `-14.9%` (`$2.110 -> $1.795`)**, **warm wall `-10.9%` (`374.4s -> 333.7s`)**, fresh input `-14.2%`, peak context `-12.8%` (`122k -> 106k`), and `-2` turns |
| **Overnight Production A/B** (`celeriant-db-bots` `session-v115`) | 4 + 66 agents | Two controlled 6–9 min Rust refactor replays (`15–28` turns, `124k–178k` peak ctx, `c80 v0.4.0` vs raw) + `1,006` live calls (`2,243` turns) | `4/4` (`100%`) | **`-25%` to `-35%` turns, `-21%` wall time (`445s` vs `560s`, `344s` vs `435s`), `-9%` to `-21%` peak ctx, `-41%` to `-43%` total input tokens**, identical perf & stack |

### 7.2 `c80 v0.5.0` 6-Arm Head-to-Head Summary (`session-v89-competitor-bench`, 72 Runs)

Tasks: `RS-1` (`arrow-rs-object-store`, greenfield cross-file feature), `RS-3` (`arrow-rs-object-store`, multi-line call-site refactor), `CEL-REF-1` (`celeriant-db-v8-lead`, 5,338L single-file field + inactive `#[cfg(feature)]` refactor), `GO-3` (`badger`, cross-package signature refactor), `GO-REF-1` (`badger`, cross-package `table.Options` vs `badger.Options` struct-field collision), and `TS-DISC-1` (`column-80`, zero-filepath discovery + cross-file TS refactor). Every arm got real `rg 15.0.0` on `PATH`, identical `verifyCmd` stopping rules, and symmetric verified `AGENTS.md` pointers + `SKILL.md` files.

| Arm | Pass | CmpFail | TotIn Geom vs A `[95% CI]` (`p`) | Cost/Pass (Mean TotIn) | Med Peak Ctx | Med Read L (vs A) | Med Grep | Warm Wall (Mean / Med) | Cold Wall (Mean / Med) | Out-Aware DirEdit | Tool Calls (`ok`/`0m`/`err`/`>10KB`) | Med Disk (Max) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **A** Control (`vanilla + rg`) | 12/12 | 0 | base (`158,863`) | `158,863` | `24,785` | `341` (base) | `2.0` | `40.0s` / `45.0s` | `40.0s` / `45.0s` | `0.0%` | `0` | `0.0 MB` |
| **C** `c80 v0.5.0` (LSP) | 12/12 | 2 | **`-14.5%`** `[-27.1%, 1.5%]` (`0.110`) | **`141,996`** | **`24,145`** | **`82` (`-76.0%`)** | **`0.0`** | `41.1s` / `42.0s` | `45.7s` / `45.8s` | **`40.8%`** | `36` (`36/0/0/4`) | **`0.0 MB`** |
| **SG** `ast-grep 0.51.3` | 12/12 | 0 | `+14.3%` `[-0.5%, 27.9%]` (`0.077`) | `178,854` | `25,912` | `319` (`-6.6%`) | `1.0` | `46.6s` / `48.9s` | `46.6s` / `48.9s` | `9.7%` | `38` (`32/6/0/0`) | `0.0 MB` |
| **PR** `probe 0.6.0` | 12/12 | 1 | `+16.9%` `[0.5%, 32.8%]` (`0.064`) | `183,143` | `27,267` | `198` (`-42.1%`) | `1.0` | `43.8s` / `41.8s` | `43.8s` / `41.8s` | `15.6%` | `39` (`39/0/0/8`) | `0.0 MB` |
| **CD** `codanna 0.18.0` | 12/12 | 0 | `+2.0%` `[-6.1%, 9.9%]` (`0.266`) | `160,427` | `27,622` | `304` (`-10.9%`) | `2.0` | `41.2s` / `44.1s` | `42.9s` / `45.0s` | `4.2%` | `31` (`29/0/2/7`) | `2.7 MB` (`15.9`) |
| **GN** `gitnexus 1.6.12` | 12/12 | 0 | `-4.1%` `[-13.6%, 5.4%]` (`0.424`) | `153,069` | `27,829` | `265` (`-22.4%`) | `2.0` | `40.2s` / `43.4s` | `53.2s` / `52.9s` | `0.0%` | `34` (`34/0/0/0`) | `49.1 MB` (`441.7`) |

Key takeaways from `session-v89-competitor-bench/analysis-cmp-v05.md`:

- **Go reversal confirmed empirically:** After Session 1's `+26%` / `+44%` Go token loss, `c80 v0.5.0` dominated both Go tasks across all 6 arms: `GO-3` hit **`-26.1%` tokens** (`60.5k` vs `81.8k`), **`0L` read on both reps**, `0` greps, `4.0` steps, and `21.6s` cold wall (faster cold than Control's `23.3s` warm); `GO-REF-1` hit **`-34.1%` tokens** (`107.1k` vs `162.6k`), **`-93.0%` reads** (`34L` vs `482L`), `0` greps, and `35.3s` cold wall (`42.5s` Control).
- **Statistically significant paired advantages over competitors (`n = 12` paired cells, two-sided exact Wilcoxon):** `c80 v0.5.0` beat `probe` (`-26.9%` tokens, `p = 0.0068`), `ast-grep` (`-25.2%` tokens, `p = 0.0269`), and `codanna` (`-16.2%` tokens, `p = 0.0425`), and beat `gitnexus` `7-0-5` head-to-head with `-10.9%` tokens (`p = 0.1763`), **`-11.0%` peak context** (`p = 0.0068`), and **`-17.0%` cold wall time** (`p = 0.0425`) at `0.0 MB` vs up to `441.7 MB` on disk.
- **Zero-read edits and clean daemon telemetry:** `c80` produced the only zero-read runs in the 72-run sweep (`3/12` runs: `GO-3` r1/r2 and `RS-3` r2 at `73.6k` tokens) and logged `36/36` OK calls (`0` daemon errors, `803 ms` average latency, `4,100 B` average output) in live `c80 stats`.
- **Honest limits exposed by the sweep:**
  - On single-file refactors with unique names (`CEL-REF-1`), vanilla `rg` beat every specialized tool (`c80` `+33.0%` tokens after `c80 shape ShardCore` hit the 10 KB shell cap on both reps, even though `c80` cut read lines `-55.6%` and caught the inactive `#[cfg(feature)]` site on line 1093 with `0` greps).
  - On zero-filepath discovery (`TS-DISC-1`), `c80` beat Control `-8.6%` with the lowest reads (`140L`), but trailed `gitnexus` (`-23.5%` warm, `73.7s` cold after `28s` / `441.7 MB` indexing) and `ast-grep` (`-18.6%`) because `c80` lacks a bare `c80 find <Symbol>` verb and read `SKILL.md` on both reps.
  - All `4/4` `c80` shell truncations occurred on giant single symbols (2× `body ObjectStore`, 2× `shape ShardCore`), and `2` direct-edit runs (`RS-3` r1 missing import, `GO-REF-1` r2 1 skipped test site) triggered a single compile retry (`CmpFail = 2` vs `0` Control).

### 7.3 Cross-Harness Replications (`Claude Code` Haiku 5.5 & Opus 5.5, 144 Runs) and Long-Horizon Production A/B

Re-running the exact same 72-run 6-arm suite on `Claude Code 2.1.346` with `claude-haiku-5-5` (`analysis-cmp-v05-claude-haiku.md`, `72/72` pass, `$0.58` total list cost) and `claude-opus-5-5` (`analysis-cmp-v05-claude-opus.md`, `72/72` pass, `$11.94` total list cost) produced a sharply different baseline driven by Claude Code's `Bash`-slicing habits:

#### `Claude Code` + `claude-haiku-5-5` (72 Runs, `$0.58` Total)

| Arm | Pass | Adopted | TotIn Geom vs A (`p`) | Adopted-Only TotIn vs A | Mean Cost USD | Warm Wall (Mean / Med) | Cold Wall (Mean / Med) | Med Peak Ctx | W-T-L |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **A** Control (`vanilla + rg`) | 12/12 | — | base (`163,024`) | base | **`$0.0070`** | **`25.2s`** / `25.7s` | **`25.2s`** / **`25.7s`** | `29,725` | **`46-0-14`** |
| **C** `c80 v0.5.0` | 12/12 | `6/12` | `+9.3%` (`0.339`) | **`-2.3%`** (`n=6`) | `$0.0077` | `36.6s`* / **`25.4s`** | `40.8s`* / `27.9s` | **`29,399`** | `34-1-25` |
| **CD** `codanna 0.18.0` | 12/12 | `5/12` | `+6.0%` (`0.266`) | `+2.8%` (`n=5`) | `$0.0077` | `27.7s` / `25.8s` | `29.3s` / `26.5s` | `29,911` | `34-1-25` |
| **SG** `ast-grep 0.51.3` | 12/12 | `7/12` | `+13.0%` (`0.077`) | `+21.3%` (`n=7`) | `$0.0084` | `30.2s` / `28.8s` | `30.2s` / `28.8s` | `32,292` | `29-1-30` |
| **PR** `probe 0.6.0` | 12/12 | `9/12` | `+22.0%` (`0.009`) | `+23.2%` (`n=9`) | `$0.0085` | `29.1s` / `28.7s` | `29.1s` / `28.7s` | `33,603` | `17-1-42` |
| **GN** `gitnexus 1.6.12` | 12/12 | `10/12` | `+28.2%` (`0.021`) | `+29.7%` (`n=10`) | `$0.0086` | `31.0s` / `30.0s` | `43.5s` / `38.1s` | `31,188` | `17-2-41` |

*\*One non-adopted Haiku outlier (`CEL-REF-1-armC-r1`, `0` `c80` calls, `perl` + `sleep 100` -> `468.8k` / `166.2s`) skewed `c80`'s 12-run means; across the other 11 runs `c80` averaged `164k` / `$0.0071` / `24.8s` warm.*

On short 25-second tasks, Haiku 5.5 natively slices files using `Bash` `grep -n` + `sed -n` (`0L` median `Read` across 5 of 6 tasks) and ignored all specialized tools on half the tasks (`c80` `0/6` on `RS-1`, `CEL-REF-1`, `TS-DISC-1`). When Haiku actually called a tool, `c80` was the only arm to beat Control (`-2.3%`, `#1` on `GO-3` `-17.9%` and `GO-REF-1` `-4.7%`), and beat `gitnexus` `10-0-2` and `probe` `9-0-3`.

#### `Claude Code` + `claude-opus-5-5` (72 Runs, `$11.94` Total)

| Arm | Pass | Adopted | TotIn Geom vs A (`p`) | Adopted-Only TotIn vs A | Mean Cost USD | Warm Wall (Mean / Med) | Cold Wall (Mean / Med) | Med Peak Ctx | Tool Calls (`ok`/`err`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **A** Control (`vanilla + rg`) | 12/12 | — | base (`111,755`) | base | `$0.1636` | `24.8s` / **`21.6s`** | `24.8s` / **`21.6s`** | **`24,241`** | `0` |
| **C** `c80 v0.5.0` | 12/12 | **`4/12`** | `-3.4%` (`0.850`) | **`-9.1%`** (`n=4`) | **`$0.1622`** | `23.0s` / `23.0s` | `27.0s` / `26.9s` | `24,668` | **`5` (`5/0`)** |
| **PR** `probe 0.6.0` | 12/12 | `0/12` | `-4.9%` (`0.733`) | n/a | `$0.1651` | `22.9s` / `22.2s` | **`22.9s`** / `22.2s` | `25,159` | `0` |
| **GN** `gitnexus 1.6.12` | 12/12 | `0/12` | `-2.7%` (`0.970`) | n/a | `$0.1648` | **`22.6s`** / `22.7s` | `34.8s` / `30.0s` | `24,780` | `0` |
| **SG** `ast-grep 0.51.3` | 12/12 | `0/12` | `-0.9%` (`0.791`) | n/a | `$0.1682` | `23.2s` / `21.8s` | `23.2s` / `21.8s` | `25,860` | `0` |
| **CD** `codanna 0.18.0` | 12/12 | `0/12` | `+7.8%` (`0.301`) | n/a | `$0.1715` | `48.7s`** / `26.2s` | `50.3s`** / `27.5s` | `24,866` | `0` |

*\*\*`GO-3-armCD-r2` (`0` `codanna` calls) passed in `132s` but left Claude Code's `Monitor` watcher running until the `300s` timeout (`302.7s`); ex-timeout `CD` warm wall mean was `25.6s`.*

Across all 72 Opus 5.5 runs, the model issued `271` `Bash` calls, `3` `Write` calls, `0` `Edit` calls, and **`0` code `Read` calls (`0L`)**. Even though every arm loaded its native `CLAUDE.md` and `.claude/skills/<tool>` cleanly (verified in `system` init logs), Opus called `ast-grep`, `probe`, `codanna`, and `gitnexus` **zero times across 48 runs**, making their overall deltas (`-4.9%` to `+7.8%`, all `p >= 0.30`) pure sampling noise plus a ~`2%–3%` `CLAUDE.md` prompt tax (visible on `GO-3`, where all 5 tool arms took identical 3-turn paths at `+2.3%` to `+3.3%`). **`c80` was the only tool Opus ever invoked** (`4/12` runs: both reps of `RS-1` and `GO-REF-1`, `5/5` clean calls), cutting `RS-1` **`-19.8%`** (`-20.0%` r1, `-19.7%` r2, `-1` turn on both reps), averaging **`-9.1%`** across adopted runs, and finishing with the lowest mean list cost (`$0.1622` vs `$0.1636` Control).

#### Three-Harness Adoption & Read-Habit Gradient (216 Controlled 6-Arm Runs)

| Harness / Model | Total Code `Read` Calls (Lines) across 72 Runs | Tool Adoption (`C` / `SG` / `PR` / `CD` / `GN`) | `c80` All-Runs vs Control | `c80` Adopted-Only vs Control |
|---|---:|---|---:|---:|
| `agy` + `gemini-4-hydrogen-medium` | `455` (`18,961L`) | `12/12` / `12/12` / `12/12` / `12/12` / `11/12` | **`-14.5%`** (`-17.4%` task med) | **`-14.5%`** (`n=12`) |
| `Claude Code` + `claude-haiku-5-5` | `45` (`3,147L`) | `6/12` / `7/12` / `9/12` / `5/12` / `10/12` | `+9.3%` (`+1.9%` ex-outlier) | **`-2.3%`** (`n=6`, only negative tool) |
| `Claude Code` + `claude-opus-5-5` | **`0` (`0L`)** | **`4/12`** / `0/12` / `0/12` / `0/12` / `0/12` | `-3.4%` (lowest mean USD) | **`-9.1%`** (`n=4`, `-19.8%` on `RS-1`) |

Conversely, on **long-horizon production Rust refactors** (`celeriant-db-bots` `session-v115`, controlled A/B replay of two real 6–9 minute multi-file tasks at `15–28` turns and `124k–178k` peak context), `c80 v0.4.0` cut turns **`-25%` to `-35%`**, wall time **`-21%`** (`445s` vs `560s`, `344s` vs `435s`), peak context **`-9%` to `-21%`**, uncached input **`-23%` to `-28%`**, and cache-read tokens **`-42%` to `-45%`** (`-41%` to `-43%` total input) with identical generated performance and stack (`1,006` live calls across `66` subagents in the same 24-hour session; blind diff reviewers scored raw `+1` to `+2` points higher for catching unmentioned neighboring helpers during full-file reads).

### 7.4 Real Backend Feature-PR Suite (`session-v90-backend-pr-bench`, 24 Runs: Rust, Go, C#)

To move past short 20-45 second tasks and test the updated `c80 skill --pointer` (which closed the `"Before full-file reads"` loophole), we ran **24 controlled runs** across three real multi-file backend feature PRs with complex type hierarchies and system invariants:

- **`RUST-TRUNC`** (`celeriant-db-v8-lead` @ `33ea771`): `ShardCore::truncate` compare-and-truncate on `ChainEnd`, `Poison::Truncated`, leader `react` mapping, and follower open rewind scrub across a 5,000-line `sequencer.rs` plus `replica.rs`, `fault.rs`, and `mod.rs`.
- **`GO-ONE2ONE`** (`defradb` PR `#4218` @ `d546f233`): replace full-scan 1-to-1 relation validation with auto-created unique secondary indexes across `collection.go`, `collection_define.go`, `collection_index.go`, and `errors.go`.
- **`CS-GRPC-SHUTDOWN`** (`KurrentDB` PR `#5678` @ `49895f5d6`): `GrpcStreamingShutdownMiddleware`, `ServerShuttingDownInterceptor`, `SERVER_ERROR_SERVER_SHUTTING_DOWN` proto, and linked-CTS cancellation across four subscription enumerators and `Streams.Read` (first live agent benchmark with standalone C# Roslyn in `c80`).

Every run used a 1-commit orphan snapshot from `${prSha}~1` (zero git history above base), masked `gh`/`curl`/`wget`/`ssh`/`nc`, `--disallowedTools WebSearch,WebFetch` on Claude, strictly offline compilers, alternating arm order (`r1: A, C`; `r2: C, A`), 100% tool-neutral user prompts, and SWE-bench held-out test grading (`0` cheats, `0` orphan processes). One-time daemon warm-up (excluded from warm wall times below): Rust `2.9s` median (`13.5s` first cold), Go `2.4s`, C# Roslyn `5.9s`.

Because raw cumulative input tokens (`uncached + cache_read`) mix expensive fresh context (`$8.00/MTok` 1h cache write on Opus 5.5) 1:1 with cheap cumulative cache reads (`$0.20/MTok`, 40x cheaper per token), this table leads with actual billed USD (where reported), fresh non-cumulative input tokens, warm wall time, and peak context bloat:

#### `agy` + `gemini-4-hydrogen-medium` (12 Runs, `n = 6` Paired Cells)

| Scope / Arm | Pass | Adopted | Fresh Input Mean (Geom vs A, `p`) | Warm Wall Mean / Med (Geom, `p`) | Peak Context Mean / Med (Geom, `p`) | Med Steps | `c80` Calls (`ok`/`err`/`>10KB`) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **A** Control (`rg 15.0.0`) | 5/6 | - | `170,798` (base) | `272.1s` / `323.7s` | `106,771` / `117,323` | `56.5` | `0` |
| **C** `c80 v0.5.0` (all 6 pairs) | 5/6 | `4/6` | `153,301` (`-11.0%`, `0.094`) | `253.0s` / `293.5s` (`-6.8%`, `0.313`) | `109,705` / `126,701` (`+0.5%`, `1.000`) | `39.0` | `19` (`19/0/0`) |
| *`RUST-TRUNC` (`n = 2` pairs)* | `1/2` / `1/2` | **`2/2`** | **`-18.4%`** (`216.8k -> 176.5k`) | **`352.9s -> 293.5s` (`-16.5%`)** | `+4.2%` (`135.8k -> 141.6k`) | `62.5 -> 39.0` | `13` (`13/0/0`) |
| *`GO-ONE2ONE` (`n = 2` pairs)* | `2/2` / `2/2` | `2/2` | `-0.5%` (`208.5k -> 207.6k`) | `347.8s -> 355.8s` (`+1.9%`) | `+8.2%` (`117.3k -> 127.1k`) | `63.5 -> 62.5` | `6` (`6/0/0`, `outline` only) |
| *`CS-GRPC-SHUTDOWN` (`n = 2`)* | `2/2` / `2/2` | `0/2` | `-13.2%` (variance, `0` calls) | `115.5s -> 109.8s` (`-4.7%`) | `-10.0%` | `20.5 -> 19.0` | `0` |

#### `Claude Code` + `claude-opus-5-5` (12 Runs, `n = 6` Paired Cells, `$15.04` Total List USD)

| Scope / Arm | Pass | Adopted | Billed USD Mean / Med (Total) | Fresh Input Mean (Geom, `p`) | Warm Wall Mean / Med (Geom, `p`) | Peak Context Mean / Med (Geom, `p`) | `c80` Calls |
|---|---:|---:|---:|---:|---:|---:|---:|
| **A** Control (`rg 15.0.0`) | 5/6 | - | `$1.299` / `$1.251` (`$7.792`) | `74,433` (base) | `194.5s` / `201.7s` | `86,160` / `77,070` | `0` |
| **C** `c80 v0.5.0` (placebo: `0/6`) | 4/6 | **`0/6`** | `$1.208` / `$0.804` (`$7.247`, `-7.0%`, `p=0.563`) | `69,613` (`-8.9%`, `0.313`) | `168.6s` / `143.6s` (`-12.2%`, `0.563`) | `81,346` / `59,243` (`-7.3%`, `0.313`) | **`0`** |

Key findings from `session-v90-backend-pr-bench/analysis-v90.md`:

- **On a genuinely large, complex state machine (`RUST-TRUNC`), `agy` + `c80` won decisively on both reps:** `c80` reached the first edit `11` to `13` turns earlier (`Turn 25 vs 38` on `r1`, `Turn 20 vs 31` on `r2`), cut fresh input **`-18.4%`**, cut warm wall time **`-16.5%`** (`59.4s` faster on average: `299.4s` vs `385.2s` and `287.6s` vs `320.5s`), cut LLM steps `71 -> 42` and `54 -> 36`, and ran `13/13` clean calls (`shape`, `outline`, `refs`, `callers`, `body --with-imports`, `0` errors). All 5 failures in the 24-run sweep were on `RUST-TRUNC`'s subtle `shard::tests::role` invariant (3/4 `r1` runs + `claude-armC-r2` started `Command::Rewind` on follower open without applying the queued write effects; all 4 other Rust suites and `16/16` Go/C# runs passed).
- **Medium Go (`GO-ONE2ONE`) was a wash when the agent only used `outline`:** `agy` called `c80 outline` `6` times (`0` `shape`/`refs`/`callers`), won `r1` (`-13.5%` fresh input, `-14.1%` wall), and lost `r2` (`+14.3%` fresh, `+20.8%` wall after 6 vs 2 `go test` debug failures) despite editing 7 turns earlier. On short greenfield C# (`CS-GRPC-SHUTDOWN`, ~`106s`, `<200L` touched files), `agy` skipped `c80` (`0/2`) under the calibrated `"large files (>500 lines)"` pointer.
- **Passive `CLAUDE.md` pointers still got `0/6` organic adoption on `Claude Code` + `Opus 5.5`:** Despite verified `CLAUDE.md` and `.claude/skills/c80/SKILL.md` loading (`skills: ['c80', ...]`) and the rewritten `"overrides default Bash habits"` wording, Opus 5.5 issued `0` `c80` calls across all 6 tool-neutral backend PR runs (`0` code `Read` calls on `11/12` runs; `cat`/`sed`/`grep`/`python3` in `Bash`). Pure run-to-run variance on those 6 untouched pairs still produced a fake `-7.0%` USD / `-12.2%` wall headline (and `-35.7%` USD on `GO-ONE2ONE`), demonstrating why live daemon telemetry (`dCalls`) is mandatory in agent benchmarks.
- **When Opus 5.5 IS cued to use `c80` on a large refactor, it pays off on real dollars and speed:** In our controlled `celeriant-db-v8-lead` `5add62a` A/B (`replication_dispatch.rs` extraction from 5,000-line `sequencer.rs`, identical `CLAUDE.md` plus a single parenthetical prompt mention of local tooling), Opus called `c80` `3/3` times (`1` `outline`, `2` `body`, `145 ms`, `0` errors), passed all 9 shard suites + `no_std`, and beat Control across every metric: **`-14.9%` actual billed USD (`$1.795` vs `$2.110`)**, **`-10.9%` warm wall (`333.7s` vs `374.4s`)**, **`-14.2%` fresh input**, **`-12.8%` peak context (`106k` vs `122k`)**, `-27.9%` thinking tokens, and `-2` turns (`20` vs `22`). On Claude Code + Opus 5.5, the bottleneck is passive pointer adoption, not tool value once invoked.

See [cli-competitor-research.md](cli-competitor-research.md) for the full 11-probe deterministic ground-truth matrix, 6×6 pairwise Win/Tie/Loss matrices, per-task medians, and transcript-level forensics.
