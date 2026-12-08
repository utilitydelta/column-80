# Adversarial Review — `c80` CLI Session 1, Phase 2

Date: 2026-12-08. Reviewer: fresh-context adversarial agent. Scope: the Phase 2
contract in `goal.md` (the `c80d` daemon, lifecycle, concurrency, disk sync,
`tsWorker`, and headless transport fixes). No files under `src/`, configs, or
the frozen tests were modified. Four evidence suites were added:

- `test/c80p2-adv-lifecycle.test.cjs` (2 failing findings)
- `test/c80p2-adv-disksync.test.cjs` (3 failing findings)
- `test/c80p2-adv-worker.test.cjs` (1 failing finding)
- `test/c80p2-adv-transports.test.cjs` (3 passing "verified good" rows)

Every finding below has a command and observed output, or a failing test that
was run. Commands were run against the built bundles from `npm run build:cli`;
every daemon experiment used an isolated `C80_RUNTIME_DIR` and was stopped or
killed afterwards (no `c80d` / `rust-analyzer` leftovers remained).

Baseline (all exit 0, no output):

```
$ npm run typecheck:cli     # node scripts/check-cli-isolation.mjs && tsc -p tsconfig.cli.json --noEmit
$ npm run typecheck
$ npm run build:cli
$ SKIP_LIVE=1 node --test test/c80p1-*.test.cjs test/c80p2-daemon.test.cjs \
      test/c80p2-disksync.test.cjs test/c80p2-transports.test.cjs
... pass 46 / fail 0 / skipped 1
```

---

## Findings

### 1. MAJOR — lock eviction is not atomic, the original owner never re-validates ownership, so two daemons can both listen for one root; `stop` then leaves an orphan

Files: `src/cli/c80d.ts:87-117` (`acquireLock`), `src/cli/c80d.ts:335-345`
(`main` proceeds after eviction without re-checking the lock),
`src/cli/daemonClient.ts:108-127` (`stopDaemon` targets only the reachable
socket).

`acquireLock` waits two seconds for a socket connect, then does an unconditional
`fs.rmSync(lockPath, { recursive: true, force: true })`. The process that
originally created the lock is never told; it resumes, does
`fs.rmSync(socketPath)`, and `server.listen()`s. The evicting starter also
listened in the meantime, so two daemons run for one canonical root. The second
listener's socket inode has been unlinked by the first, so it is unreachable but
alive. `c80 stop` talks to the reachable daemon, reports `stopped:true`, and the
orphan (plus any warm extractors it owns) survives until `C80_IDLE_MS`.

The two-second window only requires the first owner to be paused between
`mkdir(lock)` and `listen` — a SIGSTOP/debugger, a paused VM/laptop, or severe
scheduling pressure. The evidence test widens exactly that window with a
test-only `NODE_OPTIONS --require` preload that sleeps after `mkdirSync` returns;
the daemon code under test is the shipped bundle.

Evidence — `SKIP_LIVE=1 node --test test/c80p2-adv-lifecycle.test.cjs`:

```
✖ lock eviction race: one slow starter must not yield two live daemons for one root
  exactly one daemon must serve /private/var/.../c80adv-race-root-yXiVuz;
  got ["75190 ... dist/c80d.cjs ...race-root...","75191 ... dist/c80d.cjs ...race-root..."]
2 !== 1
```

Manual run (A delayed, B normal), then `c80 stop`:

```
$ ps -axo pid=,command= | grep c80d.cjs | grep <root>
70901 node dist/c80d.cjs /private/tmp/c80adv/root.HxOapi
70903 node dist/c80d.cjs /private/tmp/c80adv/root.HxOapi
$ c80 status --root <root> --json
{... "result":{"running":true,"pid":70901,...}}
$ c80 stop --root <root> --json
{"ok":true,"command":"stop","result":{"stopped":true},...}
$ ps -axo pid=,command= | grep c80d.cjs | grep <root>
70903 node dist/c80d.cjs /private/tmp/c80adv/root.HxOapi   # orphan survives stop
```

---

### 2. MAJOR — `projectRoot` is keyed with `path.resolve`, not `realpathSync`, so a symlinked spelling starts a second language server for the same project

Files: `src/cli/projectPool.ts:339-341` (`key` uses `path.resolve(projectRoot)`),
`src/cli/projectPool.ts:345-379`; `src/cli/c80d.ts:193-207`
(`resolveQueryTarget` passes the caller's `projectRoot` through untouched),
`src/cli/c80d.ts:162-174` (`warmTargets` likewise).

`goal.md` hard constraint 6 requires every `workspaceRoot` / `projectRoot` /
fixture path to be canonicalized with `fs.realpathSync()`. The pool does not: two
spellings of one physical directory (macOS `/var` vs `/private/var`, or any
symlinked workspace root) are two keys, so `resolveType`/`symbols`/`warm`
silently spawn a second `TsWorker`/language server for the same files. Status
then reports duplicate extractors, `diskSync` state is split across two handles,
and two servers do the work of one.

Evidence — `test/c80p2-adv-disksync.test.cjs`, first case:

```
✖ project identity: a symlinked projectRoot must not start a second extractor
  got [{"projectRoot":".../c80adv-ident-root-rOI513","languageId":"typescript","state":"ready",...},
       {"projectRoot":".../c80adv-ident-linkparent-r7EuHe/root-link","languageId":"typescript","state":"ready","trackedUris":1,...}]
2 !== 1
```

The same duplicate appeared in a manual run where the daemon was warmed with the
canonical `/private/tmp/...` root and queried with `/tmp/...`:

```
status: extractors: [
 {"projectRoot":"/private/tmp/c80adv/proto-root","state":"ready","trackedUris":0},
 {"projectRoot":"/tmp/c80adv/proto-root","state":"warming","trackedUris":0}]
```

---

### 3. MEDIUM — disk staleness is mtime+size only; the promised hash tiebreak does not exist, so a same-length edit with a preserved mtime answers from the stale overlay

Files: `src/cli/diskSync.ts:20-22` (`StatRecord { mtimeMs, size }`),
`src/cli/diskSync.ts:42-47` (`same()` compares only those two),
`src/cli/diskSync.ts:103-111`; `src/core/tsLsExtractor.ts:147-162`
(`getScriptVersion` returns `` `d${Math.floor(st.mtimeMs)}:${st.size}` ``).

`goal.md` Phase 2 says `diskSync.ts` "always stat tracked opened URIs + queried
target file (`mtimeMs` + `size` + hash tiebreak)". There is no hash. A file
rewritten to the same byte length with its mtime restored (rsync `-t`, tar,
restored checkouts, some editors/bookmarking tools) is judged unchanged, the
overlay keeps the old text, and the query answers stale. `getScriptVersion` has
the same limitation independently.

Evidence — `test/c80p2-adv-disksync.test.cjs`, second case (38 bytes before and
after; `mtimeMs` restored exactly with `utimesSync`):

```
✖ stat drain: a same-size edit with a preserved mtime must still be visible
  NewSym must be visible after a same-size mtime-preserving edit;
  got null (stale overlay)
```

Manual confirmation: after the edit `resolveType NewSym` -> `null` while
`resolveType OldSym` still returned the old declaration in the same file.

---

### 4. MEDIUM — a source file created after startup is invisible to `resolveType` (the root file list is frozen; no directory watcher exists)

Files: `src/core/tsLsExtractor.ts:139-162` (`getScriptFileNames` returns the
`parsed.fileNames` computed once in the constructor plus overlay keys only),
`src/cli/tsWorker.ts:35-72` (`projectRootsFor` reads tsconfig once),
`src/cli/diskSync.ts` (there is no `fs.watch` source-directory watcher, despite
the Phase 2 deliverable).

A file created under the project after the daemon started is not in
`parsed.fileNames` and is not an overlay, so the Language Service never sees it.
`resolveType` for a symbol defined only in that new file returns `null` until an
unrelated manifest edit restarts the worker. (`symbols` on the new URI *does*
work, because the daemon `ensureOpen`s it, which injects it as an overlay key —
so the two query paths disagree.)

Evidence — `test/c80p2-adv-disksync.test.cjs`, third case:

```
✖ new file after startup: a file created under the project must be resolvable
  a file created after startup must be visible to resolveType; got null
```

Manual: after creating `src/new.ts` with `export interface Later`, `symbols` on
its URI returned the correct tree while `resolveType Later` returned `null`.

The implementation also has no watcher at all (`grep -rn "fs.watch"
src/cli` is empty). The stat-on-query drain covers tracked/query-target files,
but the deliverable's "watch source dirs … watch `.git/HEAD` & `.git/index`" is
not built. See also finding 8.

---

### 5. MEDIUM — a crashed `tsWorker` is never replaced; the pool hands back the dead handle and reports the extractor `ready`

Files: `src/cli/projectPool.ts:345-357` (`get()` returns `entry.handle`
unconditionally when set), `src/cli/projectPool.ts:411-426`
(`markReadyWhenSettled` has no liveness hook), `src/cli/projectPool.ts:498-520`
(`status()` swallows a failed `trackedUris()` and leaves `state` unchanged);
`src/cli/tsWorkerClient.ts:45-59` (exit clears `this.worker` and rejects
pending), `src/cli/tsWorkerClient.ts:61-75` (a timeout deletes the pending entry
but never terminates or replaces the worker).

When the worker exits, `TsWorkerClient` sets `worker = undefined`, but the
`TsHandle` is still cached in `ProjectPool.entries`, so every subsequent query
rejects `ts worker is not running` until some *unrelated* manifest edit calls
`restart()`. `status` even keeps reporting `state: "ready"` (trackedUris 0
because the rejection is caught). The same applies to a wedged worker that
exceeds `QUERY_TIMEOUT_MS`: the timeout path has no recovery. This contradicts
the hunt requirement that "worker crash/timeout leaves the daemon able to
recover".

Evidence — `test/c80p2-adv-worker.test.cjs` (bundles the real `ProjectPool`,
fakes only `worker_threads.Worker`, then emits `exit` the way
`TsWorkerClient` observes it):

```
✖ worker crash: the next query must recover the TypeScript extractor
  a query after a worker crash must recover (spawn a replacement), not reject;
  got ts worker is not running
    at TsWorkerClient.request (...bundle...:3025)
    at TsHandle.resolveType (...bundle...:3213)
    at ProjectPool.withRead (...bundle...:3334)
```

---

### 6. MINOR — `c80 stop` against a SIGKILLed daemon reports success but leaves the stale socket and lock on disk

Files: `src/cli/daemonClient.ts:108-127` (when `isAlive` is false it returns
`false` without cleaning anything), `src/cli/commands/daemon.ts:88-98`
(`runStop` always returns `{stopped:true}` / exit 0).

`.oracle-p2.md` / `goal.md`: "`c80 stop` … removes the socket and lock dir;
idempotent (already stopped ⇒ exit 0)". Exit 0 is correct, but after a crash the
stale `<hash16>.sock` and `<hash16>.lock` survive `c80 stop`; the next `warm`
pays the two-second eviction delay and the artifacts are only cleaned then.

Evidence — `test/c80p2-adv-lifecycle.test.cjs`, second case:

```
✖ stop after SIGKILL: a stopped command removes the stale socket and lock
  stop must remove the stale socket /private/var/.../2fb1c61161cef1ed.sock
  true !== false
```

Manual: after `kill -9`, `ls -la $RT` showed both `64ca5c5d4c84cb56.lock` and
`64ca5c5d4c84cb56.sock`; after `c80 stop --json` -> `{"ok":true,...,"stopped":true}`
the same two entries were still present.

---

### 7. MINOR — a long `C80_RUNTIME_DIR` makes `listen` fail with EINVAL, and `warm` hides the reason behind a generic 15 s timeout

Files: `src/cli/paths.ts:48-54` (`socketPathFor` does no length check or
short-path fallback), `src/cli/daemonClient.ts:91-104` (daemon spawned with
`stdio: "ignore"`, so its fatal stderr is lost; the caller only sees a timeout),
`src/cli/c80d.ts:346-352`.

The hard constraint says the Unix socket path must stay strictly under 100 bytes
"even under a long temp path". The default `${tmpdir}/c80-<uid>` is short, but a
supported `C80_RUNTIME_DIR` override can exceed `sun_path`, and nothing guards or
falls back.

Evidence — runtime dir of 112 bytes:

```
$ C80_RUNTIME_DIR="$LONG" node dist/c80d.cjs "$ROOT"
c80d: server error: listen EINVAL: invalid argument /private/tmp/c80adv/bbbb.../4de9fd1b45847fca.sock
$ C80_RUNTIME_DIR="$LONG" node dist/c80.cjs warm --root "$ROOT" --json ; echo EXIT=$?
{"ok":false,"command":"warm",
 "error":{"code":"daemon-error","message":"c80d did not start for ... within 15000ms"},...}
EXIT=2
```

`sock bytes = 134`. The user sees only the 15 s timeout; the EINVAL is in the
discarded daemon stdio.

---

### 8. MINOR — `diskSync`'s `.git` stamp is dead code and `notifyWatchedFiles` has no caller

Files: `src/cli/diskSync.ts:63` (`gitStamp`), `:119-122` (computed then only
assigned), `:149-153` (`readGitStamp`); the transports' `notifyWatchedFiles`
(`src/core/raLspClient.ts:299`, `goLspExtractor.ts:224`, `pyLspExtractor.ts:319`,
`csLspExtractor.ts:299`) are never invoked anywhere in `src/cli`.

The comment says the stamp is recorded "so a future optimization can force a
full re-stat when git moved", but it drives nothing, and no
`workspace/didChangeWatchedFiles` is ever sent to a server. The stat drain still
satisfies the tested edit/revert/delete cases, so this is an unimplemented
deliverable, not a failing behaviour today.

Evidence:

```
$ grep -rn "notifyWatchedFiles\|fs.watch" src/cli
(no output)
$ grep -rn "gitStamp" src/cli
src/cli/diskSync.ts:63  private gitStamp = "";
src/cli/diskSync.ts:119-121  ... only assignment ...
```

---

### 9. MINOR — `c80 warm --lang typescript` warms nothing in a monorepo whose tsconfigs are below the repo root

Files: `src/cli/projectPool.ts:258-310` (`nearestNamed` only walks *up* from
the repo root; `languagesAtRoot` never descends), `src/cli/c80d.ts:162-174`.

`languagesAtRoot` answers "what can this repo warm" by looking for manifests at
or above the repository root. A standard monorepo with `packages/*/tsconfig.json`
and no root `tsconfig.json` therefore returns an empty warming list, so the
documented `c80 warm [--lang]` starts a daemon that warms nothing. (A direct
wire `warm` with an explicit `projectRoot` does start the nested project.)

Evidence:

```
$ C80_RUNTIME_DIR=$RT c80 warm --root /tmp/c80adv/nested-root --lang typescript --json
{"ok":true,...,"result":{"pid":...,"warming":[],...}}
$ c80 status --root /tmp/c80adv/nested-root --json
{"ok":true,...,"result":{"running":true,...,"extractors":[]}}
```

---

### 10. MINOR — `scripts/c80-bench.mjs` does not isolate or clean up daemon commands, and its cold/hot labels mean only "process-tree warm" for them

File: `scripts/c80-bench.mjs:76-83` (spawns with the inherited environment and
no `C80_RUNTIME_DIR`), `:109-110` (`run === 1 ? "cold" : "hot"`).

For `verify` the labels are meaningful. For `warm`/`status`/`stop` they label
per-invocation process warmth, which the script never explains, and a `warm`
bench leaves a daemon running in the user's default runtime dir (or attaches to a
live workspace daemon) with no teardown. That is the same class of gap the P1
review raised for refusal accounting; here the numbers are honest but the setup
is not.

Evidence:

```
$ C80_RUNTIME_DIR=$RT node scripts/c80-bench.mjs --runs 2 -- status --json
run 1/2 (cold) wall=33.3ms cli=16.3ms query=0ms status=0
run 2/2 (hot)  wall=31.8ms cli=16.0ms query=0ms status=0
$ C80_RUNTIME_DIR=$RT C80_IDLE_MS=600000 node scripts/c80-bench.mjs --runs 2 -- warm --json
run 1/2 (cold) wall=82.4ms cli=12.5ms query=56ms status=0
run 2/2 (hot)  wall=29.7ms cli=13.8ms query=2ms status=0
$ ps -axo pid=,command= | grep dist/c80d.cjs
79050 node .../dist/c80d.cjs /Users/.../column-80      # bench left it running
```

Without a `C80_RUNTIME_DIR` in the environment, the same run uses
`${tmpdir}/c80-<uid>` and can attach to a daemon the user's editor started for
the same repo.

---

## Verified good (tried to break, could not)

- Builds/typechecks: `npm run typecheck:cli`, `npm run typecheck`,
  `npm run build:cli` all exit 0; `dist/c80.cjs`, `dist/c80d.cjs`,
  `dist/tsWorker.cjs` are emitted.
- Frozen Phase 1+2 contract suite:
  `SKIP_LIVE=1 node --test test/c80p1-*.test.cjs test/c80p2-daemon.test.cjs
  test/c80p2-disksync.test.cjs test/c80p2-transports.test.cjs`
  -> 46 pass, 1 intentional skip (`no public build-lock trigger in phase 2`),
  0 fail.
- Socket surface: default socket path is absolute and `<100` bytes, parent dir
  mode `0700`, socket mode `0600` (`srw-------`), and a symlinked `cwd`
  canonicalizes to the same `socketPath` as the real root (frozen tests).
- `c80 status` on a fresh runtime dir never spawns: exit 0,
  `{running:false,socketPath}` and no `c80d` process afterwards.
- Idle reap with `C80_IDLE_MS=400`: daemon dies, socket removed, pid gone.
- `c80 stop` is graceful and idempotent (exit 0 on the second call).
- Orphans: a real Rust warm -> wait for `ready` -> `stop` left **no**
  `rust-analyzer` or `rust-analyzer-proc-macro-srv` behind, and no `c80d`:
  ```
  RA procs while running: 76499 rust-analyzer / 76790 rust-analyzer-proc-macro-srv
  after stop: NONE
  ```
  An early stop during `warm` also left no orphan (the child exits on stdin EOF).
- Protocol honesty: an unknown method returns a structured
  `{ok:false,error:{code:"internal",message:"unknown method ..."}}` (no hang);
  a request split across two writes is reassembled; multiple requests in one
  write are answered; response `id`s correlate correctly even when replies are
  out of order; ten concurrent `resolveType` sockets all returned the same
  correct cursor.
- Solution-style `tsconfig.json` (`files: []` + `references`) really loads the
  referenced projects: a symbol defined only in `packages/a/src/a.ts` resolved
  through the solution root.
- `RaLspExtractor` (fake server, `test/c80p2-adv-transports.test.cjs`):
  `initializationOptions.cargo.targetDir === true` and
  `cargo.buildScripts.enable === true`; `whenReady` on a live server that never
  sends `cachePriming` resolves via the quiet-window probe in ~2.0 s, and
  rejects in ~0.4 s when the server dies (neither hangs nor resolves on a
  corpse).
- `PyLspExtractor` (fake server): `start` opens a workspace `.py`
  (`textDocument/didOpen` observed), and a `.pyi` stub query returned in
  <200 ms rather than burning the 9 s `publishDiagnostics` poll.
- Document surface on all four stdio transports is idempotent and tracked
  (`ensureOpen` no-op on identical text, one `didChange` on change,
  `closeDocument` drops the URI and sends one `didClose`); URI construction
  percent-encodes spaces (frozen transports suite).
- Timing: `meta.coldStartMs` is process-start based (~12-20 ms in every daemon
  command), and `meta.queryMs` tracked real work (`warm` ~56 ms including
  daemon spawn, `status` ~0-2 ms, `stop` ~53 ms including socket teardown).
- Frozen blind regression: `SKIP_LIVE=1 node --test test/blind*.test.cjs` ->
  8,360 pass, 161 skip, 2 fail; both failures are pre-existing and unrelated:
  `blind-v67-p0-kill.test.cjs` reads Linux-only `/proc/sys/kernel/pid_max`
  (`ENOENT` on macOS), and `blind-ollama.test.cjs` has a timing assertion that
  passed 3/3 retries. `git diff --name-only -- 'test/blind*'` is empty.
- Channel-tag bound: `SKIP_LIVE=1 node --test test/adversarial-v58-p1.test.cjs`
  -> 58/58 pass, including the "every channel tag a comment names is a tag some
  non-comment line in src emits" bound. `c80d:` is unbracketed and does not
  count as a channel tag.

## Could not verify / residual gaps

- **`c80 status` can misreport a live daemon as stopped.** `runStatus` uses a
  2 s `requestOnce` timeout and maps *any* error to `{running:false}`
  (`src/cli/commands/daemon.ts:67-86`). `statusResult` awaits
  `pool.status()`, which awaits `trackedUris()` on each handle; for TypeScript
  that is a worker round trip queued behind any synchronous build. A long
  `getProgram`/`getNavigateToItems` could exceed 2 s and make `status` say
  `running:false` while the daemon is alive. I did not reproduce it: a 200k-line
  fixture rebuilt and answered in ~1 s, under the timeout. Treat as a latent
  race, not a demonstrated failure.
- **A worker *timeout* (not crash) is also unrecoverable.** `TsWorkerClient`
  drops the pending entry on timeout but neither terminates nor replaces the
  worker; a permanently wedged worker stays wedged. Same root cause as
  finding 5, not separately reproduced.
- **`withBuildLock` is defined but never called** (`src/cli/projectPool.ts:455`);
  Phase 2 has no compiler trigger, so the per-project-root build lock is
  untested. Likewise the RW lock was reviewed and exercised under concurrent
  requests without a deadlock, but not against a deliberately slow manifest
  restart.
- **Manifest edit before the first sync is missed.** `diskSync` only counts an
  invalidation when a manifest stat was already cached (`before !== undefined`,
  `src/cli/diskSync.ts:125-136`), so a `tsconfig.json` edited after the worker
  started but before any query is neither counted nor restarted.
- **Go** (`gopls`/`go` absent) and **real Python/pyright** were not exercised
  live; C#/Roslyn was not exercised at all. Their document surfaces are covered
  by the frozen white-box transport suite and, for Python, the fake-server
  evidence test.
- **10-way spawn stability** passed the frozen test once; it is timing
  sensitive, and finding 1 shows the lock is not robust under a widened window.
