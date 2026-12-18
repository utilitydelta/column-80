# Hardware tiers and the VRAM carve

Serves product invariant 5 and the never-auto-pull and fail-closed gating invariants in [ARCHITECTURE.md](../../ARCHITECTURE.md). The carve is the feature: co-residency of both models on a 16GB card does not happen by default, it is computed.

Files: `src/core/hardware.ts` (probe), `src/core/tiers.ts` (table, `computeTier`, `applyTier`), `src/core/ollama.ts` (`pullModel`, `PullProgress`). Flow and UI: `src/vscode/firstRun.ts`, covered in [vscode-layer](vscode-layer.md).

## Why the carve exists

On 16GB, default ollama scheduling thrashes a FIM/fn-gen alternation with 2-4.6s reloads per model swap, and `OLLAMA_MAX_LOADED_MODELS=2` alone does not fix it. Over-allocating the 30b is worse: it silently pushes the FIM model to CPU, which looks like it works while destroying the latency bar. The answer is to cap the 30b's GPU layers explicitly so the 1.5b sits 100% on GPU.

Reference config, spike-proven: 30b at `num_gpu=30` (11.6GB of a 19.2GB model on GPU, ~7.6GB CPU-resident) beside the fully resident 1.5b. Result: FIM holds 102-109ms TTFT during alternation, the 30b holds 34.6 tok/s, zero evictions. That constant lives once, as `REFERENCE_CARVE_NUM_GPU` in `src/core/config.ts`, consumed by the tier table row, so the value the live suite proves and the value the tier computes cannot drift apart.

## Probe

`probeHardware` runs exactly `nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits` behind an injectable runner, plus `os.totalmem` for RAM. It never rejects; a machine without a GPU is a supported tier, not an error. Failure taxonomy: spawn-failed (no driver, non-NVIDIA), exit-code (WSL without passthrough), unparseable. Parsing takes the max over digit-only lines (multi-GPU boxes report one line per device; both models target one GPU) and skips garbage. A wedged nvidia-smi is SIGKILLed after 3000ms and degrades through spawn-failed, so activation never hangs.

Named absence: the probe reads total VRAM, never free. A contended card (game or another LLM holding half of the 16GB) still gets the reference carve sized for an empty card, and ollama then degrades exactly the way the carve exists to prevent, with no extension evidence. Total-only is the v1 ship; free-VRAM checking is an open product call.

## The tier table

Data, not code: `computeTier` walks `TIER_TABLE` in order, first row whose inclusive MB minimums both hold wins. Bounds sit below nominal sizes because hardware reports under nominal (a 16GB card reports 16303 MiB; a 64GB box ~61826 MB).

| id | minVramMB | minRamMB | fn-gen | carve |
|---|---|---|---|---|
| `24gb` | 20480 | 0 | `qwen3.8:27b`, `qwen3.8:27b-mlx` on unified memory | none (full offload); provisional, never validated on real hardware |
| `16gb-large-ram` | 15360 | 28672 | 30b | `num_gpu=30`, the reference config, the only spike-proven row |
| `16gb-low-ram` | 12288 | 0 | dense 14b (~9GB) | none needed; both models fit resident. Doubles as the 12-16GB band |
| `below-12gb` | 0 | 0 | disabled, honest message | FIM only |

`minRamMB` 28672 is a chosen default, not a measurement: the carved 30b keeps ~7.6GB CPU-resident, which a nominal-16GB-RAM box cannot spare beside an IDE and a nominal-32GB box clears. Tuning it is a data edit, not a logic change. The FIM model is not tier data; every tier runs the same FIM path.

A failed probe selects `below-12gb`. Honesty, never optimism: a machine whose GPU cannot be seen is treated as a machine without one, because guessing risks silent thrash or CPU spill. Non-NVIDIA, non-Apple boxes land here; the manual `hardwareTier` override is the workaround.

Apple Silicon is a probe of its own: there is no nvidia-smi and no discrete GPU, so the UNIFIED memory pool (`os.totalmem`) is read as the model budget and the machine gets a real tier instead of the no-GPU path. `process.arch` cannot gate this, because it reports the PROCESS arch, not the hardware's: an arm64 Mac running the x64 build of VS Code under Rosetta 2 (the common MDM-managed shape) reports `x64`, which used to skip the Mac path and drop a 32GB M-series box to `below-12gb` with function generation disabled. `isAppleSilicon` sees through that with `sysctl -n hw.optional.arm64` (=1 on every Apple Silicon machine, absent on a real Intel Mac, and it survives translation), run through the same injectable runner as the nvidia probe. A genuine Intel Mac still falls through to the nvidia spawn and its honest `below-12gb`.

On unified memory a row with an `appleSiliconModel` runs that tag instead of its GGUF one. Only the `24gb` row has one, `qwen3.8:27b-mlx`, because no other product model has an `-mlx` tag in the Ollama registry. Measured on an M-series Mac through the product's own generate path (session-v78 measurement-p5): about twice as fast end to end on short prompts, about even on prompts near 5,000 tokens, where prefill dominates and both builds read at the same rate. MLX decode slowed during that run, so the size of the short-prompt win is not settled. The `hardwareTier` override gets the same substitution, since the probe still reports unified memory, and the `[carve]` tier line ends in `apple-silicon` when it happened. The carve compares against the selected tag. Think follows the row's model: an explicit `column80.fnGenModel` still wins, and gets the row's `think: false` only when it is the selected tag or its GGUF fallback (`qwen3.8:27b` on a Mac), as it did on every machine before the MLX tag existed. Any other explicit model gets neither.

A Mac with the GGUF tag and not the MLX build runs the GGUF tag, with one `[carve] fn-gen uses` line that names Select Hardware Tier as the way to the MLX build: the session resolution reads the local catalogue for that one case, and only when `column80.fnGenModel` is not set. When the server does not answer, the channel says the MLX tag was not checked and the session build is retried in the background, never on a gesture: at once, then 5s, 15s, 30s and 60s later. The first answer settles the tag; if none comes, one `still not checked` line says the MLX tag stands. The newest build always wins, so a retry that finishes after a settings change is dropped. A remote `apiBase` is untouched, because the probe measures this box and not the server; a client pointed at a Mac sets `column80.fnGenModel` by hand.

## applyTier, the config seam

`applyTier(config, selection, explicitFnGenModel)` folds a tier into an `FnGenConfig`, pure, fresh copy. Rules: a disabled tier returns the config untouched (disabling is command-level gating, never config surgery); an explicitly user-set model tag wins and drops the carve, because `num_gpu=30` is tuned for the 30b's layer count and riding it on a foreign tag would be a silent mis-carve; the low-RAM row's tag resolves through the `fnGenFallbackModel` setting so customization keeps working. The vscode fn-gen rebuild path composes config through this function on every tier or settings change; `numGpu` is deliberately not a user setting.

## FIM off releases the carve

`num_gpu=30` exists to leave room for the 1.5b. With `column80.fimMode: "off"` there is no 1.5b, so `computeTier` and `selectionForTier` take `TierMemoryOptions.fimEnabled: false` and strip `fnGenNumGpu` (key absent, never `undefined`). Model, think and provisional stay; the MLX substitution still happens only on unified memory. The tier line ends ` fim=off`, and the picker's `16gb-large-ram` row says the 30b runs partly on the GPU with tab completion off, because the 30b still overflows a 16GB card. Only an explicit `"off"` counts: an unknown or non-string value reads as `"on"`, so a hand-edit typo never silently drops the carve.

First run with FIM off and fn-gen NOT on this box's Ollama (cloud, `claude-code`, remote Ollama, `local-openai`) has nothing to probe, pick or pull. It returns before `probeHardware`: no nvidia-smi, no tier picker, no Ollama `listModels`, no "Start ollama serve". The record is `[carve] fim=off (no FIM model pull)`, the backend line, then `skipping hardware tier picker and Ollama readiness check`. FIM off with fn-gen on local Ollama still probes and picks, and checks only the fn-gen model.

## The local-openai tier

`fnGenProvider: "local-openai"` is off the table, like cloud, `claude-code` and remote Ollama: a synthesized `local-openai` selection, no probe, no carve (`numGpu` deleted, the server owns its offload). It is local, so `numCtx` stays and the window guard arbitrates against it.

Every misconfiguration closes the gate with one honest line and a `[carve] tier=local-openai ... reason=<r>` record: `missing-endpoint`, `non-loopback` (both before any request), `unreachable`, `no-models`, `model-missing`, `ambiguous-models`. Only `unreachable` and `no-models` are fixed by a server started a moment later, so only they arm the background re-check, on the same schedule as the Mac catalogue retry. A failed retry stays quiet; the last says `still unreachable` and names Select Hardware Tier, which reconnects on both the FIM-on and FIM-off arms. A refused gesture never dials. Wire details live in [fn-generation](fn-generation.md).

## Fail-closed gating

Every model-call entry point (`generateFunction`, the fn-gen accept hook, Repair Function) consults the tier gate. Unresolved tier (the flow failed) and disabled tier both close it: generation shows the honest message and makes no model call; the post-accept oracle still checks and surfaces but starts its repair session disabled, with the gate-close reason on the record before any round could start.

## Ratified pulls

`pullModel` streams `/api/pull` with layer-aggregated progress (`PullProgress` is clamped and high-watermarked so a bar never runs backwards). The contract around it is the invariant: `offerModelPull` in `firstRun.ts` is the sole caller, its only triggers are the first-run flow and the explicit Select Hardware Tier command, and the `[carve] pull ratified` line lands before the request starts. Activation never pulls, tier selection never pulls, a settings change never pulls. Declining a download changes nothing and leaves the extension explicit about what stays disabled and the one gesture that fixes it. No test anywhere pulls a real model.

On a Mac the offer names the MLX tag. If that pull fails, the existing `pull failed` line says why and the GGUF tag is offered once; whichever lands runs. A declined MLX offer offers nothing else; with the GGUF tag already on disk the session runs it. There is no minimum Ollama version check: the fallback on a failed pull is the guard.

First-run flow: probe, `computeTier`, QuickPick with the computed tier preselected and honest descriptions (the 24gb item says provisional), then per-missing-model ratified download offers (the FIM model only when `fimMode` is on; a run needing no model skips the Ollama check). Accepting the computed default keeps `hardwareTier: "auto"` so a hardware change re-adapts; an explicit pick persists the tier id.

## Decisions

**ADR: fail-closed tier gates.**
Context: a tier flow can fail (server down, probe hang, thrown flow) after activation, leaving the extension without a resolved tier; the tempting default is to fall back to the settings' model tags and let ollama sort it out.
Decision: no resolved tier means no model call, anywhere. Both the unresolved and disabled states close the same gate, each with an honest message and evidence, and repair sessions start disabled behind a closed gate.
Consequence: a broken flow degrades to FIM-only visibility, never to a silent mis-carve or a surprise 19GB model load. The cost, a user with working hardware blocked by a transient flow failure, is bounded by the named recovery gesture (Select Hardware Tier).
