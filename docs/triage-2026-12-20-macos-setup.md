# macOS setup triage, 2026-12-20

Working notes from checking the session-v97 auto-model-detection and setup stack on a real Mac. Nothing under `src/` was touched and nothing was committed; this is a to-do list, not a change set.

Tree: `main` at `7f55a9a` (pulled from `5f2fb48`). `npm run typecheck` clean.

## The machine it ran on

|  |  |
| :---- | :---- |
| Chip | Apple M4 Max |
| Memory | 36 GB unified (reported 36864 MB) |
| OS | macOS 27.2.1 (build 26B131) |
| arch | `arm64` (native, not Rosetta) |
| Node | 24.18.0 |
| Ollama | 0.33.0 at the time of the probe, upgraded to 0.40.24 to complete the setup |
| Models on disk | `qwen3.8:27b-mlx` (18 GB), `qwen3.8:27b`, `qwen3-coder:30b`, `qwen2.5-coder:1.5b-base` (FIM), 6 others |

Live probe output, from the shipping code:

```
[setup] machine: Apple M4 Max · 36 GB unified memory · macOS | gpu=none ram=36864
  glibc=- disk-free=520717 platform=darwin-arm64 chip="Apple M4 Max"
```

## What verified clean — no change needed

- **Probe v2** (`src/core/machine.ts`): unified memory detected, `platformKey` \= `darwin-arm64`, no `nvidia-smi` spawn on darwin, glibc absent as it should be, free disk read at the store ancestor (`~/Library/Application Support/column80/store`).  
- **Tier auto-select** (`src/core/hardware.ts`, `src/core/tiers.ts`): 36864 MB unified lands on the `24gb` row and picks `qwen3.8:27b-mlx`, carve correctly not applied on Metal (`[carve] tier=24gb … fnGen=qwen3.8:27b-mlx provisional=true apple-silicon`). That tag is installed and generates.  
- **Recommender** (`src/core/recommend.ts`): three options fit this box, best first; the 64 GB Qwen4 row excluded with the right sentence ("needs 64 GB of unified memory; this machine has 36 GB"); estimate labels honest; `j2` not raised; `MANAGED_AUTOMATION["darwin-arm64"]` false so the surface goes to the guide, which is the documented macOS shape (`docs/user-manual.md:52`).  
- **Guide** (`src/core/setupGuide.ts`): bash, correct `ollama pull` steps, right sha256 for the FIM blob, loopback connect text.  
- **End to end after the Ollama upgrade**: pull completed, `fnGenModel` written, generation works.

## Findings

Five, ranked by whether they would strand a Mac user. F1 is the one that actually bit.

### F1 — The Ollama version floor is prose only, never enforced

`ollamaMinVersion` exists on the Mac rows (`src/core/catalogue.ts:698,717,736,754`) but the only reader in the tree is `src/core/setupGuide.ts:107`, which prints it as a "Before you start" line. Nothing reads `GET /api/version`; there is no `ollamaVersion` field on `Machine`; `recommend()` has no gate for it.

Symptom seen live: on Ollama 0.33.0 the surface led with *Qwen3.8 27B \+ DFlash2 (MLX)* and "Set it up for me" produced

```
Column 80: function generation on Qwen3.8 27B + DFlash2 (MLX) needs qwen3.8:27b-dflash2-nvfp4.
Download qwen3.8:27b-dflash2-nvfp4?
```

That tag's config blob says `"requires":"0.40.12"`, so on 0.33.0 the pull lands a model the server cannot run — and `setUpOllama` (`src/vscode/setupModels.ts:523`) then writes `fnGenModel` to it, leaving function generation dead with no error at the point of consent.

Every Mac row is an Ollama row, so this is the only precondition that matters on macOS — and it is the one gate the machinery skips.

Fix options:

1. **At the offer** (cheapest, no contract change): in `setUpOllama`, read `/api/version`, compare with `row.ollamaMinVersion` via the existing `compareVersions`, and refuse with an honest line plus the upgrade command before `offerModelPull`. Nothing is written, nothing is pulled.  
2. **At the gate** (correct but a contract change): add `ollamaVersion` to `Machine` and an Ollama gate to `firstFailingGate`. Note this inserts a gate into the frozen A5 order (compute → driver → glibc → VRAM → RAM → disk), so it needs a supersession and blind-test movement, not just code.

Option 1 gets the user a correct refusal without touching anything frozen.

### F2 — The confirm quotes the whole manifest when most blobs are already on disk

The dialog said 19.4 GB. The real delta on this box was **1.27 GB**.

Evidence: the installed `qwen3.8:27b-mlx` manifest has 1209 layers (18.17 GB); the registry `27b-dflash2-nvfp4` manifest has 1295\. **1208 layer digests are identical**, and the 87 extras are exactly the DFlash2 draft (`draft.*` tensors, 5 layers) plus config/licence/params blobs. Ollama reuses content-addressed blobs, so the pull was \~1.3 GB, not 19.4 GB.

Cause: `hasModel` (`src/core/ollama.ts:737`) is exact-tag matching, so a re-tagged model is "absent"; and the confirm prices `downloadBytes` as the full manifest sum, with no knowledge of what the local store already holds. The catalogue pins sizes, not manifest digests, so the product cannot compute the delta without a registry call it must not make.

Realistic fixes:

- Text-level: word it as "up to 19.4 GB", and say Ollama skips layers it already has. Cheap, honest, no contract change.  
- Structural: pin each Ollama row's manifest digest in the catalogue and compare it to the local `/api/tags` ids; quote "already installed, nothing to download" when they match.

### F3 — The catalogue has no row for the tag the tier flow installs

`qwen3.8:27b-mlx` is `TIER_TABLE`'s `appleSiliconModel` (`src/core/tiers.ts`), not a `CATALOGUE` row. Consequences:

- `currentRowId` (`src/vscode/setupModels.ts:268`) compares `r.ollamaTag === fnGenModel`, so it can never match this Mac's tier-selected model. `worthOffering` therefore fires the "Column 80 found an Apple M4 Max. Set up the smartest models for it?" nudge on a machine already running the model the tier flow picked.  
- Set Up Models cannot offer what is installed; the only path to a recognised model is a 19.4 GB-adjacent download for a different tag.  
- The two systems can disagree about what this machine should run, with no evidence line saying so.

Fix options: add the tier tags as catalogue rows (accepting two rows for one model that can drift), or teach `currentRowId` about the resolved tier selection, or document that the tier flow is legacy and reconcile them. This one needs a product call before code.

### F4 — Two v97 test files cannot run on macOS

- `test/blind-v97-m2a-primitives.test.cjs:928-929` calls `procStart(process.pid)` and `procStart(1)` at module top level, which is `fs.readFileSync('/proc/<pid>/stat')`. On macOS the file throws at load: **0 of its tests run**, so the entire M2a contract is unverified on this platform. The file is frozen, so this needs a human ruling, not an edit.  
- `test/impl-v97-m2b-supervisor.test.cjs:322`: the 43 tests skip correctly off Linux, but the `test.after` hook calls `procs(null)` unconditionally, which reads `/proc`, so the file is reported as failed despite 39 skips and 0 real assertions. Editable file; the fix is to guard the hook with the same `LINUX` flag the tests use.

### F5 — `main` is red for Windows contract drift (not Mac-specific, but it blocks a clean sheet)

The last two commits made Windows a managed-automation platform by human decision (2026-12-19) while the frozen contracts still say Linux only:

| File | Failing test | What it asserts |
| :---- | :---- | :---- |
| `blind-v97-m1a-decision` | recommend constants | `MANAGED_AUTOMATION` is `linux-x64` only |
| `blind-v97-m1a-decision` | recommend (c) Windows 5080 | Windows options carry `setUp: "steps"` |
| `blind-v97-m1a-decision` | B2/Invariant 6 Windows | Windows managed option opens the guide |
| `blind-v97-m2c-managed` | M2c constants | `MANAGED_INSTALLER_BUILT` true, `MANAGED_AUTOMATION` Linux only |
| `blind-v97-m2c-managed` | F3/Invariant 6 Windows 4080 | as above |
| `impl-v97-m1a-decision` | constants / worked example (c) | same two assertions, editable copies |
| `impl-v97-m2a-primitives` | `buildGenLaunch` | win32 env is `{}`; code now adds `PATH` (`src/core/launch.ts:68-83`) |
| `impl-v97-m2a-primitives` | `verifySetup` residency | no `nvidia-smi` on win32; code now reads device `memory.used` (`src/core/verify.ts:333-355`) |

The blind rows need a ratifying supersession; the impl rows just need updating to the behaviour that shipped. Out of scope for macOS but it means "run the unit suite on main" is not yet a green check anyone can use as a baseline.

## v97 test state on this Mac

| File | pass | fail | note |
| :---- | :---- | :---- | :---- |
| `blind-v97-m1a-decision` | 57 | 2 | F5 contract drift |
| `blind-v97-m1b-setup-models` | 45 | 1 | F5 |
| `blind-v97-m2a-primitives` | 0 | — | F4, cannot load off Linux |
| `blind-v97-m2b-supervisor` | 0 | 0 | fully skipped, as designed |
| `blind-v97-m2c-managed` | 59 | 2 | F5 |
| `impl-v97-m1a-decision` | 43 | 2 | F5 |
| `impl-v97-m1b-setup-models` | 51 | 0 |  |
| `impl-v97-m2a-primitives` | 76 | 2 | F5 |
| `impl-v97-m2b-supervisor` | 3 | 1 (file) | F4 hook |
| `impl-v97-m2c-managed` | 48 | 0 |  |

Outside this area, `npm run test:unit` also needs `npm run build:cli` for the c80 files (most pass after); one remaining c80 failure is environmental (a test repo's `git commit` wants an SSH key passphrase) and unrelated.

## Not code changes

- **macOS one-click managed llama-server** does not exist and is documented as guide-only (`docs/user-manual.md:52`; `MANAGED_AUTOMATION` has no `darwin-arm64`). Correct as shipped.  
- **No post-setup verification on Ollama rows.** `verifySetup` covers llama-server only, so on a Mac nothing checks that the written model actually generates. The four Mac rows are all labelled estimate; nothing on this hardware has been measured.  
- **`OLLAMA_HOST=0.0.0.0:11434`** in `~/Library/LaunchAgents/com.ollama.serve.plist` exposes the model API to the LAN with no auth. Column 80 only dials loopback and `local-openai` refuses a non-loopback base, so this is a host-config note, not a product bug.

## Environment notes from the run

- Restarting Ollama: it is a user LaunchAgent (`com.ollama.serve`), not `brew services`, so `launchctl kickstart -k gui/$(id -u)/com.ollama.serve`.  
- The first spawn after the brew upgrade died with `OS_REASON_CODESIGNING` while the old process still held the symlink; launchd retried and it came up on attempt 3\. Transient, worth knowing before someone reads it as a broken upgrade.  
- `brew upgrade ollama` 0.33.0 → 0.40.24 is what unblocked the row at all; 0.40.24 satisfies both Floors (0.40.0 and 0.40.12).

## Repro recipe

```sh
# what the product sees on this box
# (probe + recommend + guide, run headless against src/core)
# -> [setup] machine: Apple M4 Max · 36 GB unified memory · macOS | … platform=darwin-arm64

# the version floor, F1
ollama --version                      # 0.33.0 => every Mac row is unreachable
curl -s localhost:11434/api/version

# the size claim, F2
python3 - <<'PY'
import json,os
loc=json.load(open(os.path.expanduser(
  "~/.ollama/models/manifests/registry.ollama.ai/library/qwen3.8/27b-mlx")))
reg=json.load(open("/tmp/dflash2-manifest.json"))   # from registry.ollama.ai/v2/library/qwen3.8/manifests/27b-dflash2-nvfp4
dl={l["digest"] for l in loc["layers"]}; dr={l["digest"] for l in reg["layers"]}
print("shared",len(dl&dr),"new layers",len(dr-dl),
      "new GB",round(sum(l["size"] for l in reg["layers"] if l["digest"] in dr-dl)/1e9,2))
PY
# shared 1208, new layers 87, new GB 1.27

# F4
SKIP_LIVE=1 node --test test/blind-v97-m2a-primitives.test.cjs   # ENOENT /proc/<pid>/stat
```

## Suggested order

1. F1 at the offer — small, no frozen contract touched, and it is the difference between an honest refusal and a 19 GB dead end.  
2. F4 impl hook — one guard, and it makes the supervisor suite usable on macOS.  
3. F5 impl rows — pure catch-up to shipped Windows behaviour.  
4. F2 wording now, digest-based pricing later.  
5. F3 after a product call on whether the tier MLX tags become catalogue rows.