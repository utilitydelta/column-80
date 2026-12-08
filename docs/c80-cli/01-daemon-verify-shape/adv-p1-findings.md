# Adversarial Review — `c80` CLI Session 1, Phase 1

Date: 2026-12-08. Reviewer: fresh-context adversarial agent. Scope: the Phase 1
contract in `goal.md` only (bundle/build, core oracle seams, zero-LSP
`c80 verify`). No files under `src/`, `package.json`, configs, or existing tests
were modified. One evidence test was added:
`test/c80p1-adv-coverage.test.cjs`.

Commands actually run are quoted under each finding (exact observed output,
trimmed where noted). A "verified good" list and residual gaps follow the
findings.

---

## Findings

### 1. MAJOR — a missing TypeScript toolchain is reported `inapplicable` with exit 0, not `toolchain-missing` / exit 2

Files: `src/cli/commands/verify.ts:184-192`, `src/core/tsOracle.ts:100-121`,
`src/core/tsOracle.ts:236-251`.

`TsOracle.detectCrateRoot` deliberately returns `undefined` when a `tsconfig.json`
exists but no project-local `node_modules/typescript` does (version honesty).
`runVerify` treats *every* `undefined` root as `verdict: "inapplicable"` and exit
0. The contract says missing toolchain is an exit-2 refusal, and the hunt rule is
"a missing toolchain must not read as clean or inapplicable". The result even
carries `ok: true`; the reason names the missing tool, but the exit code says
success.

Evidence — fixture with `tsconfig.json`, no `node_modules/typescript`:

```
$ d=$(mktemp -d /tmp/c80adv-notsc-XXXXXX); ... # tsconfig include ["src"], src/a.ts
$ ( cd "$d" && node /…/dist/c80.cjs verify "$d/src/a.ts" --json ); echo EXIT=$?
{"ok":true,"command":"verify","result":{"verdict":"inapplicable",
 "reason":"TypeScript is not installed for the project at /private/tmp/c80adv-notsc-…
 (no node_modules/typescript there or above). Install it, then try again",
 "diagnostics":[]},…}
EXIT=0
```

Contrast the Go missing-toolchain path from the same CLI (fixture with `go.mod`,
no `go` on PATH):

```
$ ( cd "$d" && PATH=/usr/bin:/bin "$NODE" /…/dist/c80.cjs verify "$d/x.go" --json ); echo EXIT=$?
{"ok":false,…,"result":{"verdict":"crashed",…},"error":{"code":"toolchain-missing","message":"spawn go ENOENT"}}
EXIT=2
```

So Go/Rust/Python/C# missing-toolchain are honest; TypeScript is the outlier.

---

### 2. MAJOR — a span-less diagnostic is attributed to the target file at line 0 / column 0 with `inTargetFile: true`

File: `src/cli/commands/verify.ts:87-99` (`line: span?.lineStart ?? 0`,
`column: span?.columnStart ?? 0`, `inTargetFile: file === targetReal` where
`file` falls back to `targetReal` when there is no span).

The contract requires 1-based line/column and defines `inTargetFile` as "the
diagnostic's resolved file IS the file asked about". A diagnostic with no span
has no resolved file, yet the CLI fabricates the target path, reports line 0,
column 0, and sets `inTargetFile: true`. Any config-/module-level diagnostic hits
this: TypeScript global diagnostics (`TS18003`, and historically other `TSxxxx`
config errors) and `GoOracle`'s span-less `go: <verdict>` diagnostics
(`src/core/goOracle.ts:262-273`, `spans: []`).

Evidence — `tsconfig.json` whose `include` names a missing file, target
`src/a.ts`:

```
$ ( cd "$d" && node /…/dist/c80.cjs verify "$d/src/a.ts" --json ); echo EXIT=$?
{"ok":true,…,"result":{"verdict":"errors",…
 "diagnostics":[{"file":"/private/tmp/c80adv-global2-…/src/a.ts","line":0,"column":0,
 "severity":"error","code":"TS18003","message":"No inputs were found in config file
 '/private/tmp/…/tsconfig.json'…","inTargetFile":true}]},…}
EXIT=1
```

The `file` field names `a.ts` while the message names `tsconfig.json`; the
coordinates are 0-based-invalid. (A different fixture, `TS5023`, did carry a real
`tsconfig.json(1,49)` span and mapped correctly — the defect is the no-span
path.)

---

### 3. MAJOR — `--remediate` is advertised and accepted but silently does nothing

Files: `src/cli/c80.ts:29,63-72,118-124`; `src/cli/commands/verify.ts` (the
`remediate` option is passed but never read).

`USAGE` advertises `verify <file> [--remediate]`, the parser sets
`remediate = true` and passes it to `runVerify`, and `runVerify` ignores it. The
result has no `remediation[]`, no refusal, and no warning that the LSP leg did
not run — it is byte-identical to a plain verify. An agent asking for
remediation cannot tell it was skipped. If Phase 1 intentionally defers the
remediation leg to Phase 3, the honest Phase 1 behaviour is an exit-2 usage
refusal, not a silent no-op.

Evidence:

```
$ node dist/c80.cjs verify "$f" --json            > plain.json;     echo EXIT=$?   # EXIT=1
$ node dist/c80.cjs verify "$f" --remediate --json > remediate.json; echo EXIT=$?   # EXIT=1
plain has remediation? false keys: [ 'verdict','file','languageId','projectRoot','diagnostics' ]
remediate has remediation? false keys: [ 'verdict','file','languageId','projectRoot','diagnostics' ]
outputs identical: true
```

---

### 4. MINOR — `typecheck:cli` does NOT fail on a `vscode` import; the goal's negative hygiene claim is false

Files: `tsconfig.cli.json:14` (`"types": ["node"]`); goal Phase 1 blind-oracle
bullet "`npm run typecheck:cli` fails if a test file in `src/cli/` imports
`vscode`".

`types: ["node"]` suppresses automatic inclusion of `@types` packages but does
**not** block explicit module resolution: `import * as vscode from "vscode"`
still resolves `node_modules/@types/vscode/index.d.ts` and typechecks clean. The
blind suite only asserts the positive (`typecheck:cli` succeeds); it never
asserts the negative, so nothing tests this claim.

Evidence — a scratch project with the repo `node_modules` and an exact clone of
the CLI compiler options:

```
$ tsc --noEmit --module Node16 --moduleResolution Node16 --target ES2022 \
      --types node --skipLibCheck x2.ts      # x2.ts: import * as vscode from "vscode"; …
tsc EXIT=0

$ esbuild ... x2.ts                           # same file, no `external`
✘ [ERROR] Could not resolve "vscode"
```

A *type-only* import (`import * as vscode` used only in a type annotation) is
also accepted by tsc and then elided by esbuild, producing a bundle with no
`vscode` string at all — so it passes both checks. Runtime safety still holds for
value imports because `build:cli` cannot resolve `vscode`, and the bundle-regex
test catches a left-behind reference. The gap is that the documented
`typecheck:cli` guard does not exist.

---

### 5. MINOR — a check that ran and failed with no parseable diagnostic is always labelled `error.code = "toolchain-missing"`

File: `src/cli/commands/verify.ts:240-261` (hardcoded
`error: { code: "toolchain-missing", … }`).

The branch is reached on any `!success && errorDiagnostics.length === 0`, not
only on spawn failure. A toolchain that started and exited non-zero with no
parsed diagnostic is reported as a missing toolchain. (Exit code 2 and
`verdict: "crashed"` are correct; only the code is misleading.)

Evidence — fake `cargo` on PATH that exits 101 with empty output:

```
$ ( cd "$d" && PATH="$d/bin:$PATH" node /…/dist/c80.cjs verify "$d/src/lib.rs" --json ); echo EXIT=$?
{"ok":false,…,"result":{"verdict":"crashed",…,"reason":"cargo check failed with no error to show; see the output channel"},
 "error":{"code":"toolchain-missing","message":"cargo check failed with no error to show; see the output channel"},…}
EXIT=2
```

`cargo` was present and ran; `toolchain-missing` is false.

---

### 6. MINOR — `verdict: "clean"` / exit 0 is possible while `diagnostics` contains an error

File: `src/cli/commands/verify.ts:239-274`. `errorDiagnostics` is computed but
only consulted in the `!checked.success` branch; when `checked.success` is true
the verdict is unconditionally `"clean"` even if an error-severity diagnostic
was parsed.

A misbehaving toolchain (or a wrapper that swallows the exit code) produces a
self-contradictory result. No stock oracle currently does this, so this is a
defensive gap, not a live misreport.

Evidence — fake `dotnet` that writes an error-severity SARIF result and exits 0:

```
$ ( cd "$d" && C80_CS_TARGET="$d/A.cs" PATH="$d/bin:$PATH" node /…/dist/c80.cjs verify "$d/A.cs" --json ); echo EXIT=$?
ok true verdict clean errors 1
EXIT=0
```

---

### 7. MINOR — `scripts/c80-bench.mjs` hides refusals/failures and can mislabel cold/hot

File: `scripts/c80-bench.mjs:100,109-110` (`timed = records.filter(queryMs number)`,
`cold: timed[0]`, `hot: timed.slice(1)`), and the summary omits status/verdict.

Two problems:

1. The `hot` rollup contains only `wallMs`/`coldStartMs`/`queryMs` — no status
   and no verdict — and the harness exits 0 even when every run is a refusal.
2. `cold` is `timed[0]`, not `records[0]`. If run 1's stdout is not JSON (a
   crash/refusal in text mode, or a time-out), the first *parseable* run is
   labelled cold in the summary while `records[]` still calls it `"hot"`, and
   `hot` excludes it. Unparseable runs also inject `0` into every `all.*` stat.

Evidence — a refused verify in JSON mode still yields harness exit 0 and a
status-free `hot` rollup:

```
$ node scripts/c80-bench.mjs --runs 2 -- verify /tmp/does-not-exist.ts --json
HARNESS_EXIT=0
run 1/2 (cold) … status=2 verdict=-
run 2/2 (hot)  … status=2 verdict=-
hot keys [ 'wallMs', 'coldStartMs', 'queryMs' ]
```

Same command in text mode (stdout not JSON):

```
$ node scripts/c80-bench.mjs --runs 2 -- verify /tmp/does-not-exist.md
HARNESS_EXIT=0
summary: cold=null, all.queryMs = {min:0,p50:0,p95:0,max:0}, records statuses = [2,2]
```

---

### 8. MINOR — the committed `bench-p1-ts.json` contradicts the current build and the stated timing claim

File: `docs/c80-cli/01-daemon-verify-shape/bench-p1-ts.json` (every record
`coldStartMs` is `0` or `1`).

`session-state.md`/`progress.md` state ~12-25 ms CLI cold start and the Rust
artifact shows 12-15 ms, but the TS artifact's `coldStartMs` is 0-1 ms —
consistent with a bundle built before `PROCESS_START_MS` was wired, i.e. stale
evidence. Regenerating the same benchmark from the current bundle:

```
$ node scripts/c80-bench.mjs --runs 2 -- verify src/cli/commands/verify.ts --json
run 1/2 (cold) wall=1564.1ms cli=15.9ms query=1508ms status=0 verdict=clean
run 2/2 (hot)  wall=1490.2ms cli=15.6ms query=1459ms status=0 verdict=clean
```

The timing mechanism itself is fine (coldStart is process-start-based; see
verified-good), but the checked-in TS artifact does not support the claim.

---

### 9. MINOR — `invalidateCoverageCache(root)` does not canonicalize/normalize the root

File: `src/core/compilerOracle.ts:814-831` (`prefix = \`${root}\u0000\`` exact
string match).

Cache keys are `${crateRoot}\u0000${filePath}`. If a caller passes a realpath'd
root while the entry was keyed under a symlinked (or trailing-slash) root, the
clear silently misses — contrary to the goal's "canonicalize roots everywhere".
The CLI passes canonical paths today, so this is a Phase-2/daemon robustness
gap, not a current CLI bug.

Evidence — new test `test/c80p1-adv-coverage.test.cjs`, second case
("KNOWN LIMITATION…"), which keys a dark answer through a symlinked root and
clears with the canonical root:

```
$ SKIP_LIVE=1 node --test test/c80p1-adv-coverage.test.cjs
✔ root scoping: invalidating root A leaves root B's cached dark answer intact
✔ KNOWN LIMITATION: invalidateCoverageCache does not canonicalize; a symlink-keyed entry survives a realpath'd clear
pass 2 / fail 0
```

The first case confirms ordinary per-root scoping is correct.

---

### 10. MINOR — unimplemented commands return an envelope whose `command` is `"verify"`

File: `src/cli/c80.ts:136` (`failure("verify", …)` is the fallback for every
non-`verify` command).

`CliEnvelope.command` is the requested command in the wire contract. `status`,
`shape`, `warm`, and `stop` all return `"command": "verify"`, so a client
keying on the envelope field is misled about which command failed.

Evidence:

```
$ node dist/c80.cjs status --json; echo EXIT=$?
{"ok":false,"command":"verify","error":{"code":"usage","message":"command status is not available yet…"}}
EXIT=2
```

---

### 11. NIT — a marker-less Python file verified by absolute path from an unrelated cwd is `inapplicable` / exit 0

Files: `src/cli/c80.ts:120` (`workspaceRoot: process.cwd()`),
`src/cli/commands/verify.ts:118-124`, `src/core/pyOracle.ts:233-251`.

The bare-root fallback is the *current working directory*, not the target's
directory. A standalone `.py` file passed by absolute path (a normal invocation
from a shell) is therefore reported not-checked, even though pyright could check
it and its own directory is an obvious root.

Evidence:

```
$ node dist/c80.cjs verify /private/tmp/c80adv-pycwd-…/a.py --json; echo EXIT=$?   # cwd = column-80
{"ok":true,…,"result":{"verdict":"inapplicable",
 "reason":"/private/tmp/…/a.py is not inside a Python project (no pyproject.toml, … and no workspace folder), so it was not checked"}}
EXIT=0
```

Same file run with `cwd` = its directory is checked and reports the type error
(exit 1). The reason is honest, hence NIT rather than a contract breach.

---

### 12. NIT — `--wait-ready` with no value is silently accepted (and consumes the next token)

File: `src/cli/c80.ts:76-82` (`i += 1` unconditionally; no validation that a
numeric value follows).

`verify file.ts --wait-ready --json` consumes `--json` as the wait value and
succeeds; `--wait-ready abc` is accepted. Zero-LSP verify ignores the value, so
the impact is limited to the future daemon leg, but the flag is not parsed to its
declared `<ms>` grammar.

Evidence:

```
$ node dist/c80.cjs verify "$f" --wait-ready --json; echo EXIT=$?
{"ok":true,…}     # no usage error; `--json` was swallowed as the value
EXIT=1
```

---

### 13. NIT — the per-run SARIF directory is left behind (files are cleaned, the dir is not)

File: `src/core/csOracle.ts:328-338` creates `<tmpdir>/c80-cs-<uid>` with mode
0700; `parseCheckOutput` unlinks each `.sarif` but nothing removes the directory,
and `mkdirSync(..., mode: 0700)` does not tighten a pre-existing directory's
permissions.

Evidence from the concurrent fake-`dotnet` run:

```
$ ls -ld "$TMPDIR/c80-cs-$(id -u)"
drwx------@ … /var/folders/…/T/c80-cs-501
$ ls "$TMPDIR/c80-cs-$(id -u)"/*.sarif | wc -l
0
```

Harmless hygiene, but the goal says "cleaned".

---

## Verified good (tried to break, could not)

- Build/typecheck: `npm run typecheck:cli`, `npm run typecheck`,
  `npm run build:cli` all exit 0 with no output/warnings; `npm run build`
  (extension) still exits 0. (`dist/c80.cjs` shebang is the first bytes,
  mode 0755, 95 KB.)
- Blind Phase 1 suite plus the evidence test:
  `SKIP_LIVE=1 node --test test/c80p1-*.test.cjs` -> 17/17 pass, 0 skipped.
- Contract exit codes 0/1/2 for the verify matrix: clean -> 0, real errors -> 1,
  `.md` unsupported -> 2 (`unsupported-language`), missing file -> 2
  (`not-found`), unknown flag -> 2 (`usage`), missing positional -> 2 (`usage`).
  Flags before/after the file (`--json`, `--no-wait`, `--wait-ready <ms>` on
  either side) all work.
- `--json` stdout purity: the blind `NODE_DEBUG=module` test passes (one JSON
  object on stdout, logs on stderr). `[oracle]` lines observed only on stderr in
  every run.
- Real TypeScript: `node dist/c80.cjs verify src/core/extraction.ts --json` ->
  `verdict: "clean"`, exit 0, `queryMs` ~1.45 s.
- Real Rust (known-clean): from `~/work/celeriant/celeriant-db`,
  `verify celeriant_msg/src/lib.rs --json` -> `verdict: "clean"`, exit 0,
  `queryMs` ~103 ms.
- Located errors are 1-based: broken Rust `line 2 column 5` (E0308), broken
  Python `line 1 column 10`, fake C# `line 1 column 1`, all with
  `inTargetFile: true`; a broken sibling TS file yields `inTargetFile: false`.
- Offline: a fake `cargo` on PATH logged `CARGO_NET_OFFLINE=true` from the real
  child env; with the host exporting `false`, the child saw `false`. Catalog's
  `cargo metadata` env pin is asserted by the blind test; targeted oracle/catalog
  regression tests (251) pass. Go spawn env pins `GOPROXY=off/GOWORK=off`
  (inspection; not runnable here); C# uses `--no-restore`; TS uses the
  project-local tsc; pyright is the bundled package.
- C# SARIF concurrency/isolation: two simultaneous `c80 verify` runs on the same
  `.csproj` with different fake-`dotnet` nonces each reported its own nonce
  (`nonce=nA`, `nonce=nB`), both exit 1, zero `.sarif` files left, directory
  0700. The default (no `sarifRunId`) deterministic path is unchanged
  (`blind-v10-csoracle` passes) and the CLI passes one `randomUUID()` per
  process.
- Zero-vscode at runtime: `grep -c 'require("vscode")\|from "vscode"'` on
  `dist/c80.cjs` -> 0; `esbuild.cli.mjs` lists no `external`; `src/core` and
  `src/cli` contain no `vscode` imports.
- `.vscodeignore` contains `dist/c80*.cjs`, `dist/tsWorker.cjs`,
  `esbuild.cli.mjs`, `tsconfig.cli.json`, and `scripts/**`; `npm run build`
  does not invoke the CLI build.
- No new runtime dependency: `package.json` deps unchanged (only `pyright`);
  the lockfile diff is just the mirrored `engines.node`.
- macOS paths: every fixture lived under `/var/...` canonicalized to
  `/private/var/...`; the CLI realpath'd `workspaceRoot`, target, and diagnostic
  files; the blind tests' symlinked `node_modules/typescript` resolution works
  (`resolveTscPath` follows symlinks).
- Coverage cache: root-scoped invalidation works for two distinct roots
  (`test/c80p1-adv-coverage.test.cjs`, first case).
- Timing semantics: `meta.coldStartMs` is `Date.now() - performance.timeOrigin`
  (process start) and reads ~14-16 ms consistently; `meta.queryMs` tracks the
  toolchain (~100 ms warm cargo, ~1.5 s tsc) and 0 when no toolchain ran.
- Regression: `SKIP_LIVE=1 node --test` over
  `blind4-oracle-run`, `blind-v10-csoracle`, `impl-v10-csoracle`,
  `blind-v3-catalog`, `impl-catalog`, `blind/impl-v9-tsoracle`,
  `blind/impl-v11-pyoracle`, `blind/impl-v23-gooracle` -> 251/251 pass. The
  frozen `RustOracle.buildCheckCommand` four-arg shape is unchanged.
- `git status` shows no changes to `src/vscode/**` or `test/blind*.test.cjs`.

## Could not verify / residual gaps

- **Go live paths** (`gopls`/`go` absent). Only the missing-toolchain path was
  exercised (it is honest: crashed/exit 2). Go's span-less `go:` diagnostics
  share finding 2's code path by inspection.
- **Real .NET/Roslyn.** `dotnet` exists, but a real restore/build would touch
  network/project state; C# was exercised with a fake `dotnet` instead. The
  SARIF round-trip and concurrency isolation were verified; Roslyn diagnostic
  fidelity was not.
- **`dist/c80d.cjs` / `dist/tsWorker.cjs`.** Their sources are Phase 2, so the
  Phase 1 goal line saying `esbuild.cli.mjs` emits them cannot hold yet; the
  script conditionally builds them once the sources exist. Not a Phase 1
  functional defect, but the deliverable list and the phase split disagree.
- **Full `npm run test:unit`:** 15,276 pass, 370 skipped, **1 fail** —
  `test/blind-v67-p0-kill.test.cjs` reads Linux-only
  `/proc/sys/kernel/pid_max` and throws `ENOENT` on macOS. The file is frozen,
  unmodified, and unrelated to this session; it is a pre-existing
  platform-incompatibility, not a Phase 1 regression.
- **Exact-repo `tsconfig.cli.json` negative test.** The vscode-import evidence
  used an exact clone of its compiler options against the repo's `node_modules`
  (adding a file under `src/cli/` would have violated the review rules); the
  resolution behaviour is config-driven and is the same.
- **Whether `--remediate` is intentionally deferred** to Phase 3 (session-state
  says P3). If so, the finding is only that Phase 1 must refuse the flag rather
  than no-op.
