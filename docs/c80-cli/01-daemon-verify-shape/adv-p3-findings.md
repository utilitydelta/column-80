# Adversarial Review — Phase 3 (`c80 shape`, `verify --remediate`, dogfood)

Reviewer: adversarial review agent. Scope: `docs/c80-cli/01-daemon-verify-shape/goal.md` Phase 3, contract `.oracle-p3.md`, sources `src/cli/shapeCore.ts`, `src/cli/commands/shape.ts`, `src/cli/commands/verify.ts`, `src/cli/c80d.ts`, `src/cli/tsWorker.ts`, `src/cli/projectPool.ts`.

Every finding below has a repro command and observed output, and the deterministic ones are encoded in `test/c80p3-adv-shape.test.cjs` (six rows red, two green guards). No `src/`, config, or existing test was modified. A pre-existing benchmark daemon (pid 15861, socket under `/private/tmp/c80bench.dFWYoI`) was leaked before this review and was terminated; it was the only reason the frozen dogfood test failed on the first run.

Baseline commands run (all green): `npm run typecheck:cli`, `npm run typecheck`, `npm run build:cli`, `npm run build`, `test/adversarial-v58-p1.test.cjs` (58/58), P1+P2 adversarial suites (55 pass / 1 skip), frozen `test/blind*.test.cjs` (8361 pass / 1 fail — see residual R4).

---

## Findings

### F1 (High) — TS transitive defs are hollow; the block carries type NAMES, not field shapes

**Files:** `src/cli/shapeCore.ts:64-90` (member fallback feeds only the walk), `src/core/tsExtraction.ts:612-620` (`tsRenderDerivedDef` prefers the bodyless quickinfo), `src/core/crossFileShape.ts:552-556` (`tsShapeHooks.renderDef`).

**Claim:** For a multi-file TypeScript shape, `defs[Customer].def` and `defs[Address].def` are only `interface Customer` / `interface Address` — their fields never render. The root's fields do appear, but under the header `Methods of \`Order\``, so fields are mislabelled as methods. The Phase 3 deliverable "transitive local field shapes" is not delivered for TS; only names and the root's member list are.

**Evidence:** fixture `Address <- Customer <- Order`, `c80 shape Order --file src/main.ts --json`:

```
defs: [ {name:"Order",def:"interface Order"},
        {name:"Customer",def:"interface Customer"},
        {name:"Address",def:"interface Address"} ]
block: "Methods of `Order`:\nid: string\ncustomer: Customer\n\ninterface Order\n\ninterface Customer\n\ninterface Address"
```

Contrast: the same command against Python renders real bodies (`class Customer:\n    name: str\n    address: Address`), so the reach works; only TS rendering is hollow. The root `id`/`customer` lines are fields, not methods.

**Red test:** `ADV-F1` asserts each def contains its own field name. Fails.

---

### F2 (Medium) — A same-file target emits a self-import

**Files:** `src/cli/shapeCore.ts:133-144` (`importLineFor` called unconditionally; no tier-1 same-file check), `src/core/tightenRatify.ts:849` (`importLineFor` is given the hit, not the target/def identity).

**Claim:** When `--file` IS the defining file, no import is needed, but the CLI emits one. This produces an invalid/duplicate self-import in the consumer.

**Evidence:**

```
$ c80 shape Order --file src/types.ts --json        # types.ts defines Order
definedIn: ".../src/types.ts"
importLine: "import { Order } from \"./types\";"     # self-import

$ c80 shape Service --file src/types.ts --json
importLine: "import { Service } from \"./types\";"

# Python, same file:
importLine: "from main import Order"                 # definedIn is src/main.py
```

**Red test:** `ADV-F2`. Fails.

---

### F3 (Medium) — `--budget` is not honest: the member block is appended with zero budget accounting

**Files:** `src/cli/shapeCore.ts:150-155` (root method block appended after `walkDataShape` unconditionally), `src/cli/shapeCore.ts:126-131` (walk budget).

**Claim:** `--budget 1` (contract: data-shape token budget; `walkTokMaxFor(1)` = 1 token ≈ 4 chars) drops every def by `budget`, but `block` is still non-empty and tens of chars long because the root's member list is appended outside the walk. A type reported `dropped` still contributes content, so the output is not bounded and the drop report is incomplete (nothing names the retained member block).

**Evidence:**

```
$ c80 shape Order --file src/main.ts --budget 1 --json
defs: []
droppedBy: [{name:"Order",cause:"budget",budgetBound:{kind:"walk",tok:1}},
            {name:"Customer",...},{name:"Address",...}]
block: "Methods of `Order`:\nid: string\ncustomer: Customer"   # len 49 > 4

$ c80 shape Service --file src/types.ts --budget 1 --json
defs: []; droppedBy:[Service budget];
block: "Methods of `Service`:\nping(): void\npong(x: number): string"  # len 58
```

`--budget 20/10` otherwise drops honestly; causes are always one of the four allowed; `dropped`/`droppedBy` never overlap `defs`.

**Red test:** `ADV-F3` (all defs dropped ⇒ block must be empty). Fails.

---

### F4 (High) — `shape` never waits for extractor readiness; `--no-wait`/`--wait-ready` are parsed and discarded

**Files:** `src/cli/c80d.ts:351-372` (shape dispatch never awaits `whenReady`), `src/cli/projectPool.ts:451-497` (`get` awaits `start`, readiness tracked separately), `src/cli/c80.ts:222` (`--no-wait` is `continue`), `src/cli/c80.ts:225-256` (`--wait-ready` value discarded).

**Claim (two symptoms, one root cause):**
1. The frozen contract promises exit 2 / `error.code = "warming"` when a start is still warming under `--no-wait`. The flag is a no-op: a cold invocation blocks and succeeds.
2. Because no readiness gate exists, a cold Python shape answers a **false `not-found`** for a type that exists; the immediate retry on the same daemon succeeds. This is an untrustworthy negative.

**Evidence:**

```
# cold runtime, --no-wait
$ C80_RUNTIME_DIR=<fresh> c80 shape Order --file src/main.ts --no-wait --json
exit 0, queryMs 273, resolved true          # expected exit 2, code "warming"

# --wait-ready is not even validated
$ c80 shape Order --file src/main.ts --wait-ready not-a-number --json   # exit 0

# Python, cold daemon then immediate retry, same runtime
$ C80_RUNTIME_DIR=<fresh> c80 shape Order --file src/main.py --json
{"ok":false,"code":"not-found","msg":"no python type named Order resolved ...","queryMs":156}
$ C80_RUNTIME_DIR=<same> c80 shape Order --file src/main.py --json
{"ok":true,"typeName":"Order","queryMs":945}
```

`status` reports the Python extractor `ready` within ~1s, but the very first `shape` already returned `not-found`.

**Red test:** `ADV-F4` (`--no-wait` cold must be exit 2 `warming`). Fails. (The Python cold race is manual evidence; it is environment-timed, so it is not pinned as a flaky test.)

---

### F5 (High) — `--file` on `.tsx`/`.jsx` resolves the wrong project root and refuses

**File:** `src/cli/projectPool.ts:305-320` — `projectRootForFile` handles `typescript`/`javascript` but not `typescriptreact`/`javascriptreact`, although `languageForFile` (`src/cli/language.ts:10-15`) returns those ids.

**Claim:** `c80 shape Comp --file pkg/src/Comp.tsx` from a repo root whose tsconfig lives in a package subdirectory falls back to `workspaceRoot`, starts the TS worker at the wrong root, and exits 2 `daemon-error`. The identical `.ts` file resolves because its language id is handled.

**Evidence:** fixture `packages/app/tsconfig.json`, `packages/app/src/{Comp.tsx,plain.ts}`:

```
$ c80 shape Plain --file packages/app/src/plain.ts --json   # .ts control
exit 0, projectRoot ".../packages/app"

$ c80 shape Comp --file packages/app/src/Comp.tsx --json    # .tsx
exit 2 {"code":"daemon-error","message":"no TypeScript project could be started (... c80adv-tsx-XCSKyi: no typescript package resolvable ...)"}
```

Running from `packages/app` works (`projectRoot` is then cwd), proving the file-resolution path is the defect.

**Red test:** `ADV-F5`. Fails.

---

### F6 (High) — Rust shape is not implemented at all; the refusal is a false `not-found`

**Files:** `src/core/raLspClient.ts` — `RaLspExtractor` has no `resolveTypeCursorByName` (only `qualifyImport` at 472), `src/cli/projectPool.ts:186-191` (returns `undefined` when absent), `src/cli/shapeCore.ts:97-99` (returns `undefined`), `src/cli/commands/shape.ts:142-150` (maps to `not-found`). The Phase 3 deliverable "Add CLI-side Rust `workspace/symbol` lookup helper" and the promised `src/cli/addressing.ts` are absent.

**Claim:** Every Rust shape refuses `not-found`, even for an existing type and even after `status` reports the rust-analyzer extractor `ready` — so the code is not a missing-symbol fact but a missing feature wearing `not-found`.

**Evidence** (`~/work/celeriant/celeriant-db`, `AggregateEventBatch` exists in `celeriant_msg/src/response/aggregate_event_batch.rs:14`):

```
# cold
$ c80 shape AggregateEventBatch --lang rust --json
exit 2 {"code":"not-found","message":"no rust type named AggregateEventBatch resolved from ...","queryMs":347}

# after polling status to state=ready (~40s of rust-analyzer indexing)
$ c80 shape AggregateEventBatch --lang rust --json
exit 2 {"code":"not-found",...,"queryMs":4}
```

**Red test:** `ADV-F6` (guarded on cargo + rust-analyzer + the fixture). Fails.

---

### F7 (Medium) — Transitive types reachable only through a type alias are silently omitted

**Files:** `src/cli/shapeCore.ts:64-76` (`tsFieldsFromMembers` takes the alias-resolved member signature), `src/core/crossFileShape.ts` (`fieldTypeCursor` anchors on the source token; the source says the alias, the member says the target), `src/core/dataShape.ts` (unresolved edge is a stop, not a drop).

**Claim:** For `type Alias = Target; interface Holder { x: Alias }`, the walk sees field type `Target` (from the resolved member signature) but the declaration token is `Alias`, so the edge is not resolved. `Target` never appears in `defs` and — worse — is absent from `droppedBy`, so the omission is silent.

**Evidence:**

```
$ c80 shape Holder --file src/main.ts --json
defs: [{name:"Holder",def:"interface Holder"}]
droppedBy: []
block: "Methods of `Holder`:\nx: Target\n\ninterface Holder"
```

`x: Target` proves the alias was resolved for display; `Target` is still not walked and no bound claims it.

---

### F8 (Low) — Duplicate type names report `not-found`, not the frozen `ambiguous-symbol`

**Files:** `src/core/extraction.ts:1293-1320` (`selectSoleTypeCursor` returns `undefined` on >1 distinct candidate), `src/cli/commands/shape.ts:142-150`, `src/cli/protocol.ts:17` (`ambiguous-symbol` exists but is never emitted anywhere in `src/cli`).

**Claim:** Two distinct `interface Dup` declarations in different included files are refused (correct not to pick), but with `error.code = "not-found"` and “no … type named Dup resolved”, which tells the user the type does not exist. The contract defines `ambiguous-symbol` for exactly this.

**Evidence:** `src/a.ts` and `src/b.ts` each `export interface Dup`:

```
$ c80 shape Dup --file src/a.ts --json   → exit 2, code "not-found"
$ c80 shape Dup --file src/b.ts --json   → exit 2, code "not-found"
$ c80 shape Dup --lang typescript --json → exit 2, code "not-found"
```

---

### F9 (Low) — C# `--file` shape refuses with `daemon-error`, not `unsupported-language`

**Files:** `src/cli/commands/shape.ts:73-88`, `src/cli/projectPool.ts:416-432` (`languageKind` has no `csharp`), `src/cli/c80d.ts:361-363`.

**Evidence:** an existing `foo.cs`:

```
$ c80 shape Foo --file foo.cs --json
exit 2 {"code":"daemon-error","message":"unsupported language csharp"}
```

Honest about the capability, but the stable error code is wrong (a `daemon-error` implies the daemon broke; it did not).

### F10 (Low) — `verify --no-wait` / `--wait-ready` are also inert; `--lang` mismatch for manifest discovery

- `src/cli/c80.ts:81-110`: verify accepts `--no-wait` and validates `--wait-ready` numerically, then discards both. Harmless for zero-LSP verify, but the frozen CLI surface advertises them.
- `src/cli/projectPool.ts:323-339`: `--lang typescriptreact` (and any `--lang`) searches only at/above the repo root; a nested `packages/app/tsconfig.json` yields `not-found "no … project manifest at or above"`. `--file` is the intended anchor; report as UX gap only.

---

## Verified good (commands + observation)

1. **Transitive dedup / diamond** — `GUARD` in `test/c80p3-adv-shape.test.cjs`: `Root{left,right}` → `Shared` in `defs` exactly once. Green.
2. **Cross-file addressing** — `c80 shape Order --file src/main.ts`: `definedIn` ends `src/types.ts`, `importLine` is `import { Order } from "./types";`, `languageId` `typescript`. Correct.
3. **Budget drops, named bound, disjoint** — `--budget 20`: `droppedBy:[{Address,cause:"budget",budgetBound:{kind:"walk",tok:13}}]`, no dropped name in `defs`. Frozen test green.
4. **Invalid budgets refused honestly** — `0`, `-1`, `3.5`, `abc` ⇒ exit 2, `error.code = "usage"`; `10^21`/`1e9` resolve. `GUARD` green.
5. **Polyglot ambiguity** — frozen test: Rust+TS root with neither flag ⇒ exit 2, `ambiguous-language`, message names `rust, typescript`. Green.
6. **Other addressing refusals** — unknown type ⇒ exit 2 `not-found`; missing file ⇒ `not-found`; existing `.md` ⇒ `unsupported-language`; Go with no gopls ⇒ exit 2 `toolchain-missing` (“spawn gopls ENOENT”). Green.
7. **Python shape (warm)** — `c80 shape Order --file src/main.py` returns three class bodies with fields; `importLine` present. (Reach works; only the cold-readiness race in F4 bites.)
8. **Remediate isolation** — fixture with errors in `target.ts` (2), `other.ts` (2), `third.ts` (1): exit 1, `verdict:"errors"`; diagnostics keep `inTargetFile` per file; `remediation` has exactly the 2 target errors, every `file` canonicalizes to `target.ts`; no `other.ts` entry. Frozen test green.
9. **`qualifyEdit` is target-local and real** — sole value provider: `remediation[0].qualifyEdit = {range:0,0-0,0, newText:"import { soleExport } from \"./provider\";\n\n"}`. (An interface used in a value position yields no fix — correct TypeScript behaviour, not a product bug.)
10. **Daemon unavailable mid-remediate degrades honestly** — `C80_RUNTIME_DIR=/dev/null/x c80 verify … --remediate`: exit 1, `verdict "errors"`, remediation present with compiler payload and **no** `qualifyEdit`; `queryMs 15356` (the 15s spawn wait). No crash.
11. **Clean / inapplicable / crashed** — clean file ⇒ exit 0, no `remediation`; bare `.ts` with no tsconfig ⇒ `verdict "inapplicable"` exit 0; `.md` ⇒ `unsupported-language` exit 2; missing ⇒ `not-found` exit 2.
12. **One shared daemon, concurrency, stop** — six concurrent `shape` processes against one root/runtime: all exit 0 (`Order`/`Customer`), `status` shows one pid and one ready typescript extractor; `stop` exit 0 and zero `c80d.cjs` processes remain.
13. **TS-worker death recovery (pool level)** — `test/c80p2-adv-worker.test.cjs` “worker crash: the next query must recover the TypeScript extractor” passes (simulated `exit` ⇒ replacement handle, query does not reject).
14. **Timing is real** — cold `shape`: `coldStartMs 14.4`, `queryMs 272`; hot: `coldStartMs 14.6`, `queryMs 12`. `verify --remediate` reports its work (e.g. `queryMs 703`). Meta is not a constant.
15. **Regression** — `git status` shows zero changes under `src/vscode/` and `test/blind*.test.cjs`; bundles contain zero `require("vscode")`/`from "vscode"`; `.vscodeignore` excludes `esbuild.cli.mjs`, `tsconfig.cli.json`, `dist/c80*.cjs`, `dist/tsWorker.cjs`; channel-tag scan 58/58; P1+P2 adversarial 55 pass/1 skip; `npm run build` and `npm run build:cli` green.

---

## Residual gaps

- **R1 — TS-worker death through `c80d shape` end-to-end.** Only the `ProjectPool` recreation path is tested (passing P2 test); a crashed worker observed through a live `shape` request was not exercised (no debug hook to kill a single worker thread).
- **R2 — Python cold-readiness race (F4b)** is timing-dependent; reproduced twice but not encoded as a regression test to avoid a flaky suite. It should become deterministic once `shape` awaits `whenReady`.
- **R3 — Go / C# shape have no live positive path** on this host: `gopls`/`go` absent, C# not in the CLI pool. Their refusals are honest but no positive shape was measured.
- **R4 — `test/blind-v67-p0-kill.test.cjs` fails before running** because it reads Linux-only `/proc/sys/kernel/pid_max`, which does not exist on macOS. This is platform/environment, pre-existing, and unrelated to Phase 3 (`git status` confirms the file is untouched). It means `npm run test:unit` cannot be fully green on this host for reasons outside this phase.
- **R5 — `src/cli/addressing.ts` (a stated Phase 3 deliverable) does not exist**, and `documentSymbolsForTest` was not promoted to `documentSymbols(uri)` with `KindScheme = "lsp"`; the daemon still calls `documentSymbolsForTest`. Behavior is mostly present in other files; the abstraction/contract named by the goal is not.
- **R6 — Same-language multi-project resolution** (two tsconfigs, no `--file`/`--lang`) silently takes `languagesAtRoot()[0]` rather than naming candidates. The frozen contract only requires ambiguity across *languages*, so this was not scored as a finding.

---

## Adversarial test file

`test/c80p3-adv-shape.test.cjs` — 8 rows: `ADV-F1..F6` red (findings), 2 green guards (diamond dedup, invalid-budget refusal). Run:

```
SKIP_LIVE=1 node --test test/c80p3-adv-shape.test.cjs
# tests 8 / pass 2 / fail 6
```

The six failures are the evidence for F1, F2, F3, F4, F5, F6; they are expected to go green as the findings are fixed.
