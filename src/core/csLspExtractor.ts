/**
 * Headless C# surface extractor, the test transport: spawns the user's installed
 * Roslyn LS (Microsoft.CodeAnalysis.LanguageServer.dll) over `dotnet ... --stdio`
 * and drives it via raw LSP — the raLspClient / tsLsExtractor analog. This is
 * the signature-bearing transport the live oracle drives (real member sets on a
 * broken buffer, real completionItem/resolve signatures, the real fully-qualify
 * action), the falsification the fake-runner unit suite cannot reach.
 *
 * NOT the product path: the product reuses the user's running LS through the
 * vscode command API (src/vscode/csExtractor.ts). This spawns its own process,
 * fine for a test but a rival in the extension. Do not wire it into extractorFor.
 *
 * Lives in src/core because it bundles headless and imports no vscode; the purity
 * gate forbids vscode, not child_process. All member/kind rendering delegates to
 * the C#-shaped pure helpers (csExtraction) so both transports render identically.
 *
 * Roslyn mechanics honored (proven against a live Roslyn server probe):
 *  - after initialize/initialized, `project/open` with the csproj file:// URI
 *    (the custom Roslyn protocol; --autoLoadProjects alone does nothing);
 *  - incremental didChange sync is MANDATORY (full-text replacement corrupts the
 *    server's view), so applyEdit sends a single ranged change;
 *  - server->client workspace/configuration is answered with an array of nulls
 *    (or `false` for Roslyn automatic-restore keys when `disableAutomaticRestore`
 *    is enabled), every other server->client request with null;
 *  - readiness is the workspace/projectInitializationComplete notification.
 */

import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import { signalChild } from "./signalChild";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import {
  type CallHierarchyCapable,
  type CallHierarchyIncomingCall,
  type CallHierarchyItem,
  callHierarchyClientCapabilities,
  hasCallHierarchyCapability,
  parseCallHierarchyItems,
  parseIncomingCalls,
} from "./callHierarchyLsp";
import {
  CompletionMember,
  DefinitionLocation,
  HoverSurface,
  QualifyEdit,
  ReferenceLocation,
  ReferenceQuery,
  SourceCursor,
  SurfaceExtractor,
  TypeNameHint,
  resolutionReachedWrongTree,
  membersFromDocumentSymbols,
  toReferenceLocations,
} from "./extraction";
import {
  csLspMemberKind,
  csLspSymbolRole,
  isCsAddImportAction,
  isCsFullyQualifyTitle,
  parseCsHover,
  resolveCsTypeCursorWithHint,
  csPreResolveSignature,
  isCsObjectDeclaredMember,
  toCsCompletionMember,
  toCsSymbolMember,
} from "./csExtraction";

// A backstop against a wedged LS: a request that never gets a reply rejects
// instead of hanging the caller (and the test process) forever. Cold init can
// take ~12s; a warm query is single-digit ms. This is a hang guard, not an SLA.
const REQUEST_TIMEOUT_MS = 60_000;

// Roslyn defers the completion signature to completionItem/resolve (it rides
// `documentation`), so a member LIST resolves the first N for breadth.
const MEMBER_RESOLVE_CAP = 32;
// A freshly-loaded project can lag completion by a few ms; bounded retries on an
// empty member-site result absorb the race without masking a genuinely empty set.
const COMPLETION_RETRIES = 6;

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LspRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

interface LspTextEdit {
  range: LspRange;
  newText: string;
}

interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<{ edits?: LspTextEdit[] }>;
}

interface LspMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

export interface CsLspStartOptions {
  projectRoot: string;
  // One project path or file:// URI, or several — used when opening via `project/open`.
  csproj?: string | string[];
  // Solution (.slnx or .sln) path or file:// URI — takes precedence over `csproj` via `solution/open`.
  solution?: string;
  // Path to Microsoft.CodeAnalysis.LanguageServer.dll (launched via `dotnetBin ?? "dotnet"`).
  serverDll?: string;
  // Path to a native executable apphost (e.g. `roslyn-language-server` or extension apphost).
  serverBin?: string;
  // Optional `dotnet` host binary path when launching `serverDll` (defaults to `"dotnet"`).
  dotnetBin?: string;
  // When true (default, backward-compatible for standalone/live-test callers),
  // read queries lazily open unopened URIs from disk. When false (daemon pool),
  // read queries never emit `textDocument/didOpen` or `textDocument/didChange`.
  lazyOpen?: boolean;
  // When true, answer Roslyn's `workspace/configuration` query for automatic
  // restore (`projects.dotnet_enable_automatic_restore`) with `false` so
  // opening a NuGet-referencing workspace never triggers an implicit network
  // restore or writes a failed `obj/project.assets.json`. Defaults to `false`.
  disableAutomaticRestore?: boolean;
  // When true, isolate the spawned Roslyn child with an ephemeral `<clear />`
  // `NuGet.Config` inside `logDir` and cleared `RestoreSources` / `NuGetAudit`
  // env vars so design-time MSBuild/NuGet restore can resolve only local SDK
  // targeting packs and can never issue outbound HTTP requests (even for
  // non-local TFMs or custom repo/user `NuGet.Config` feeds). Defaults to `false`.
  offlineNugetRestore?: boolean;
  // Optional parent directory for the ephemeral `cs-lsp-log-*` directory
  // (defaults to `os.tmpdir()`).
  logRoot?: string;
}

export class CsLspExtractor implements SurfaceExtractor, CallHierarchyCapable {
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private buffer = Buffer.alloc(0);
  private readonly versions = new Map<string, number>();
  // Last text sent for each uri, so the member-site gate can read the line under
  // the cursor and incremental didChange can diff against the prior buffer.
  private readonly texts = new Map<string, string>();
  private projectInitialized = false;
  private projectInitializedAt: number | undefined;
  private readonly activeRestoreTokens = new Set<string>();
  private callHierarchySupported = false;
  // Set once the process dies or errors; every pending and future request then
  // rejects with it instead of hanging.
  private dead: Error | undefined;
  private readonly logDir: string;
  private readonly lazyOpen: boolean;
  private readonly ownsLogDir: boolean;
  private readonly disableAutomaticRestore: boolean;
  private readonly offlineNugetRestore: boolean;

  private constructor(
    private readonly proc: ChildProcessWithoutNullStreams,
    logDir: string,
    lazyOpen = true,
    ownsLogDir = false,
    disableAutomaticRestore = false,
    offlineNugetRestore = false,
  ) {
    this.logDir = logDir;
    this.lazyOpen = lazyOpen;
    this.ownsLogDir = ownsLogDir;
    this.disableAutomaticRestore = disableAutomaticRestore;
    this.offlineNugetRestore = offlineNugetRestore;
    proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    proc.stderr.on("data", () => {}); // Roslyn logs to stderr; not the oracle's concern
    proc.stdin?.on?.("error", (err) => this.failAll(new Error(`roslyn LS stdin error: ${err.message}`)));
    proc.on("error", (err) => this.failAll(new Error(`roslyn LS process error: ${err.message}`)));
    proc.on("exit", (code, signal) =>
      this.failAll(new Error(`roslyn LS exited before replying (code=${code}, signal=${signal})`)),
    );
  }

  // Reject every in-flight request with the terminal error and refuse new ones.
  private failAll(err: Error): void {
    if (!this.dead) {
      this.dead = err;
    }
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(this.dead);
    }
    this.pending.clear();
  }

  static async start(opts: CsLspStartOptions): Promise<CsLspExtractor> {
    const hasServerBin = typeof opts.serverBin === "string" && opts.serverBin.length > 0;
    const hasServerDll = typeof opts.serverDll === "string" && opts.serverDll.length > 0;
    if (!hasServerBin && !hasServerDll) {
      throw new Error("CsLspExtractor.start requires serverBin or serverDll");
    }
    const hasSolution = typeof opts.solution === "string" && opts.solution.length > 0;
    const rawProjects =
      opts.csproj === undefined
        ? []
        : (Array.isArray(opts.csproj) ? opts.csproj : [opts.csproj]).filter(
            (p): p is string => typeof p === "string" && p.length > 0,
          );
    if (!hasSolution && rawProjects.length === 0) {
      throw new Error("CsLspExtractor.start requires solution or csproj");
    }

    const hasLogRoot = typeof opts.logRoot === "string" && opts.logRoot.length > 0;
    const logBase = hasLogRoot ? opts.logRoot! : os.tmpdir();
    if (hasLogRoot) {
      fs.mkdirSync(logBase, { recursive: true });
    }
    const logDir = fs.mkdtempSync(path.join(logBase, "cs-lsp-log-"));
    let client: CsLspExtractor | undefined;
    try {
      let spawnEnv: NodeJS.ProcessEnv | undefined;
      if (opts.offlineNugetRestore === true) {
        // Place the empty NuGet config inside `logDir` so `dispose()` removes it
        // automatically alongside Roslyn logs (RAII cleanup, zero extra temp dirs).
        const offlineNugetConfig = path.join(logDir, "offline.nuget.config");
        fs.writeFileSync(
          offlineNugetConfig,
          '<?xml version="1.0" encoding="utf-8"?>\n<configuration>\n  <packageSources>\n    <clear />\n  </packageSources>\n</configuration>\n',
          "utf8",
        );
        spawnEnv = buildOfflineRestoreEnv(process.env, offlineNugetConfig);
      }
      const commonArgs = ["--stdio", "--logLevel", "Warning", "--extensionLogDirectory", logDir];
      const spawnOpts = {
        cwd: opts.projectRoot,
        stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
        ...(spawnEnv !== undefined ? { env: spawnEnv } : {}),
        windowsHide: true,
      };
      const proc = hasServerBin
        ? spawn(opts.serverBin!, commonArgs, spawnOpts)
        : spawn(opts.dotnetBin ?? "dotnet", [opts.serverDll!, ...commonArgs], spawnOpts);
      client = new CsLspExtractor(
        proc,
        logDir,
        opts.lazyOpen ?? true,
        true,
        opts.disableAutomaticRestore ?? false,
        opts.offlineNugetRestore ?? false,
      );
      const rootUri = pathToUri(opts.projectRoot);
      const initResult = await client.request("initialize", {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: "cs-extraction" }],
        capabilities: {
          window: { workDoneProgress: true },
          workspace: {
            configuration: true,
            workspaceFolders: true,
            didChangeWatchedFiles: { dynamicRegistration: true },
          },
          textDocument: {
            completion: {
              completionItem: {
                snippetSupport: false,
                // PLAINTEXT only. The signature rides `documentation`, whose
                // FIRST LINE is the signature — but only in the plaintext form
                // Roslyn returns when markdown is not offered.
                // Advertising markdown makes Roslyn fence the documentation
                // (```csharp\n<sig>\n```\n<prose>), which buries the signature
                // behind the fence line; plaintext keeps it on line one, matching
                // the captured contract and the product (vscode-command) path.
                documentationFormat: ["plaintext"],
                // The signature/doc are filled on completionItem/resolve; advertise
                // both fields as resolvable so Roslyn defers them lazily.
                resolveSupport: { properties: ["documentation", "detail"] },
              },
            },
            hover: { contentFormat: ["markdown", "plaintext"] },
            // No linkSupport: Roslyn then returns a plain Location whose range is
            // the type-name span already (the definition primitive still handles a
            // LocationLink defensively).
            definition: {},
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            callHierarchy: callHierarchyClientCapabilities(),
            codeAction: {
              codeActionLiteralSupport: { codeActionKind: { valueSet: ["quickfix"] } },
              resolveSupport: { properties: ["edit"] },
            },
          },
        },
      });
      client.callHierarchySupported = hasCallHierarchyCapability(
        (initResult as { capabilities?: unknown } | null)?.capabilities,
      );
      client.notify("initialized", {});
      // Explicit workspace loading owns project discovery (`--autoLoadProjects`
      // is never passed): prefer `solution/open` when a solution is supplied,
      // otherwise open the explicit `.csproj` list via `project/open`.
      if (hasSolution) {
        client.notify("solution/open", { solution: toFileUri(opts.solution!) });
      } else {
        client.notify("project/open", { projects: rawProjects.map(toFileUri) });
      }
      return client;
    } catch (err) {
      if (client !== undefined) {
        client.dispose();
      } else {
        try {
          fs.rmSync(logDir, { recursive: true, force: true });
        } catch {
          // best-effort log cleanup
        }
      }
      throw err;
    }
  }

  /** Push `text` as this document's buffer, opening it if it is not open yet.
   *
   *  IDEMPOTENT, AND THAT IS NOT TIDINESS. A second `didOpen` for a document
   *  Roslyn already holds is not ignored and is not a degrade: Roslyn asserts on
   *  it (`didOpen received for … which is already open`, LspWorkspaceManager.cs
   *  line 109) and the process dies on SIGABRT. Measured live while taking a C#
   *  baseline — the server aborted mid-run and every subsequent row recorded
   *  "nothing resolved" in 0ms, which reads as a very fast product and is a
   *  corpse (`server-death-looks-like-a-product-answer`).
   *
   *  The collision is structural rather than careless. `ensureOpen` opens a
   *  document LAZILY the first time any request touches it, so a caller keeping
   *  its own opened-set cannot know which files this class already opened on its
   *  behalf — and a cross-file walk makes exactly that happen, since the walk
   *  opens def files it discovers while the transport is opening them too. So
   *  the guard belongs here, where `versions` is the one authority on what is
   *  open, and not in every caller.
   *
   *  An already-open document takes the `didChange` path instead, which is the
   *  same incremental sync `applyEdit` uses and which Roslyn requires (a
   *  full-text replacement corrupts its view). Re-pushing identical text is then
   *  a no-op change rather than a crash. */
  openDocument(uri: string, text: string): void {
    // Keyed on `texts`, not `versions`, and the two are always set together:
    // `applyEdit` falls BACK to this method when it has no stored text, so
    // keying on the map it reads is what makes the pair provably non-recursive
    // rather than non-recursive by an invariant a later edit could break.
    if (this.texts.has(uri)) {
      this.applyEdit(uri, text);
      return;
    }
    this.versions.set(uri, 1);
    this.texts.set(uri, text);
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "csharp", version: 1, text },
    });
  }

  applyEdit(uri: string, newText: string): void {
    const old = this.texts.get(uri);
    if (old === undefined) {
      this.openDocument(uri, newText);
      return;
    }
    const version = (this.versions.get(uri) ?? 1) + 1;
    this.versions.set(uri, version);
    this.texts.set(uri, newText);
    // Incremental sync is MANDATORY — a full-text replacement corrupts Roslyn's
    // view. Send a single ranged change spanning exactly the differing middle.
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [incrementalChange(old, newText)],
    });
  }

  // Lazily open a document from disk the first time it is queried, so a caller
  // that only loaded the project (never pushed a buffer) still gets served —
  // Roslyn needs the file open before it answers textDocument/* on it.
  // `text`, when given, is used instead of reading disk; the no-text path is
  // exactly the lazy open this method always had.
  ensureOpen(uri: string, text?: string): void {
    if (this.versions.has(uri)) {
      if (text !== undefined && this.texts.get(uri) !== text) {
        this.applyEdit(uri, text);
      }
      return;
    }
    let value = text;
    if (value === undefined) {
      try {
        value = fs.readFileSync(fileURLToPath(uri), "utf8");
      } catch {
        return; // not on disk and not pushed: the request will degrade honestly
      }
    }
    this.openDocument(uri, value);
  }

  /** Every URI currently open in this server session (what diskSync must stat). */
  trackedUris(): string[] {
    return [...this.versions.keys()];
  }

  /** Send textDocument/didClose and drop the URI from every tracked map.
   *  Idempotent: an untracked URI sends nothing. */
  closeDocument(uri: string): void {
    if (!this.versions.has(uri)) {
      this.texts.delete(uri);
      return;
    }
    this.versions.delete(uri);
    this.texts.delete(uri);
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  /** workspace/didChangeWatchedFiles (types: 1=created, 2=changed, 3=deleted). */
  notifyWatchedFiles(changes: Array<{ uri: string; type: 1 | 2 | 3 }>): void {
    this.notify("workspace/didChangeWatchedFiles", { changes });
  }

  /** Send `workspace/didChangeWatchedFiles` and settle Roslyn's workspace view
   *  under the caller's exclusive write lock so the immediately following query
   *  sees edited, created, and deleted unopened `.cs` files without races.
   *
   *  Roslyn debounces `workspace/didChangeWatchedFiles` (~200-250ms) and updates
   *  its project graph / `workspace/symbol` index asynchronously for creates
   *  (~500-700ms) and deletes (~1200ms). For edited unopened files, a synchronous
   *  transient `didOpen` + `didClose` refreshes Roslyn's `FileTextLoader` immediately
   *  (~10-15ms) without leaving the document tracked; creates and deletes wait on
   *  bounded LSP visibility probes sharing one `timeoutMs` deadline. */
  async notifyWatchedFilesAndSettle(
    changes: Array<{ uri: string; type: 1 | 2 | 3 }>,
    timeoutMs = 2500,
  ): Promise<void> {
    if (changes.length === 0 || this.dead !== undefined) {
      return;
    }
    this.notifyWatchedFiles(changes);

    const created: string[] = [];
    const changed: string[] = [];
    const deleted: string[] = [];
    const seen = new Set<string>();
    for (const change of changes) {
      const key = `${change.type}\u0000${change.uri}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      if (change.type === 1) {
        created.push(change.uri);
      } else if (change.type === 2) {
        changed.push(change.uri);
      } else if (change.type === 3) {
        deleted.push(change.uri);
      }
    }

    const deadline = Date.now() + timeoutMs;

    // Edited unopened files: flush Roslyn's cached document text immediately via
    // a synchronous transient open+close (strictly skipped for already-open URIs
    // because a duplicate didOpen aborts Roslyn).
    const TRANSIENT_REFRESH_CAP = 64;
    if (changed.length > 0 && changed.length <= TRANSIENT_REFRESH_CAP) {
      for (const uri of changed) {
        if (this.dead !== undefined) {
          return;
        }
        if (this.versions.has(uri) || !uri.startsWith("file:")) {
          continue;
        }
        let text: string;
        try {
          text = fs.readFileSync(fileURLToPath(uri), "utf8");
        } catch {
          continue;
        }
        this.notify("textDocument/didOpen", {
          textDocument: { uri, languageId: "csharp", version: 1, text },
        });
        this.notify("textDocument/didClose", { textDocument: { uri } });
      }
    } else if (changed.length > TRANSIENT_REFRESH_CAP) {
      const wait = Math.min(350, Math.max(0, deadline - Date.now()));
      if (wait > 0) {
        await delay(wait);
      }
    }

    // Newly created files: probe type-bearing files first via `workspace/symbol`
    // so genuine type-less files (e.g. top-level statements or attribute-only
    // files) cannot starve type-bearing files in the same batch.
    const createdWithType: Array<{ uri: string; probeName: string }> = [];
    const createdTypeless: string[] = [];
    for (const uri of created) {
      if (!uri.startsWith("file:")) {
        continue;
      }
      let diskText: string;
      try {
        diskText = fs.readFileSync(fileURLToPath(uri), "utf8");
      } catch {
        continue;
      }
      const probeName = firstCsTypeDeclName(diskText);
      if (probeName !== undefined) {
        createdWithType.push({ uri, probeName });
      } else {
        createdTypeless.push(uri);
      }
    }

    for (const { uri, probeName } of createdWithType) {
      if (this.dead !== undefined || Date.now() >= deadline) {
        return;
      }
      while (this.dead === undefined && Date.now() < deadline) {
        try {
          const raw = await this.workspaceSymbols(probeName);
          const hits = Array.isArray(raw) ? (raw as Array<{ location?: { uri?: unknown } }>) : [];
          if (hits.some((h) => typeof h.location?.uri === "string" && sameFileUri(h.location.uri, uri))) {
            break;
          }
        } catch {
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await delay(Math.min(50, remaining));
      }
    }

    for (const uri of createdTypeless) {
      if (this.dead !== undefined || Date.now() >= deadline) {
        return;
      }
      const fileDeadline = Math.min(deadline, Date.now() + 700);
      while (this.dead === undefined && Date.now() < fileDeadline) {
        try {
          const syms = await this.request("textDocument/documentSymbol", { textDocument: { uri } });
          if (Array.isArray(syms) && syms.length > 0) {
            break;
          }
        } catch {
          break;
        }
        const remaining = fileDeadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await delay(Math.min(50, remaining));
      }
    }

    // Deleted files: wait until Roslyn drops the removed document from its workspace.
    for (const uri of deleted) {
      if (this.dead !== undefined || Date.now() >= deadline) {
        return;
      }
      if (!uri.startsWith("file:")) {
        continue;
      }
      while (this.dead === undefined && Date.now() < deadline) {
        try {
          const syms = await this.request("textDocument/documentSymbol", { textDocument: { uri } });
          if (!Array.isArray(syms) || syms.length === 0) {
            break;
          }
        } catch {
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        await delay(Math.min(50, remaining));
      }
    }
  }

  async whenReady(timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.dead) {
        throw this.dead;
      }
      if (this.projectInitialized) {
        if (!this.offlineNugetRestore || this.disableAutomaticRestore) {
          return;
        }
        // Roslyn starts local targeting-pack `Restore` ~15ms AFTER emitting
        // `workspace/projectInitializationComplete`. Wait a short grace window
        // to observe the `$/progress` begin, then wait until active restore
        // finishes (bounded) so `obj/project.assets.json` is written before
        // subsequent `dotnet build --no-restore` calls run.
        const initAt = this.projectInitializedAt ?? Date.now();
        const restoreCap = Math.min(deadline, initAt + 15_000);
        const now = Date.now();
        if (now >= restoreCap || (now - initAt >= 80 && this.activeRestoreTokens.size === 0)) {
          return;
        }
      }
      if (Date.now() > deadline) {
        throw new Error("roslyn LS did not finish project initialization before the timeout");
      }
      await delay(this.projectInitialized ? 50 : 150);
    }
  }

  async completeMembers(cursor: SourceCursor): Promise<CompletionMember[]> {
    if (this.lazyOpen) {
      this.ensureOpen(cursor.uri);
    }
    // Member-site gate (the tsExtractor pattern): the LS returns the in-scope
    // world at a non-member position, so proceed only when the text before the
    // cursor is an identifier-dot shape. `[]` is the honest "no members". NOTE:
    // the regex is not itself string/comment/float-safe (a `.` inside a string,
    // a `1.` float), so it leans on the upstream fimMemberSite gate and on the
    // LS returning empty inside strings/comments; a standalone hardening is
    // deferred. When `lazyOpen === false` and the buffer is not locally open,
    // pass the query directly rather than silently short-circuiting.
    const storedText = this.texts.get(cursor.uri);
    let triggerChar: string | undefined;
    if (storedText !== undefined) {
      const line = (storedText.split("\n")[cursor.line] ?? "").slice(0, cursor.character);
      if (!/\.[A-Za-z0-9_$]*$/.test(line)) {
        return [];
      }
      triggerChar = line.endsWith(".") ? "." : undefined;
    } else if (this.lazyOpen) {
      return [];
    }
    for (let attempt = 0; attempt <= COMPLETION_RETRIES; attempt++) {
      const members = await this.completeOnce(cursor, triggerChar);
      if (members.length > 0 || attempt === COMPLETION_RETRIES) {
        return members;
      }
      await delay(150);
    }
    return [];
  }

  private async completeOnce(cursor: SourceCursor, triggerChar: string | undefined): Promise<CompletionMember[]> {
    const raw = await this.request("textDocument/completion", {
      textDocument: { uri: cursor.uri },
      position: { line: cursor.line, character: cursor.character },
      context: triggerChar ? { triggerKind: 2, triggerCharacter: triggerChar } : { triggerKind: 1 },
    });
    const items = (Array.isArray(raw) ? raw : ((raw as { items?: unknown[] })?.items ?? [])) as Array<{
      label?: unknown;
      kind?: unknown;
      detail?: unknown;
      labelDetails?: { description?: unknown };
      documentation?: unknown;
      data?: unknown;
    }>;
    const members: CompletionMember[] = [];
    let resolved = 0;
    for (const item of items) {
      const kind = csLspMemberKind(item.kind);
      if (kind === undefined) {
        continue; // keyword/snippet/text: never a member
      }
      const label = typeof item.label === "string" ? item.label : "";
      const detail =
        typeof item.detail === "string"
          ? item.detail
          : typeof item.labelDetails?.description === "string"
            ? item.labelDetails.description
            : undefined;
      // The `object` filter runs BEFORE the budget, not after it: a member that
      // misses the resolve has no signature and is dropped at render, so a
      // budget spent on the four universal members and the project's blanket
      // `object` extensions costs real properties their lines. Filtering after
      // the resolve buys back nothing.
      if (isCsObjectDeclaredMember(csPreResolveSignature(label, detail))) {
        members.push(toCsCompletionMember(label, undefined, kind));
        continue;
      }
      let documentation = documentationText(item.documentation);
      if (documentation === undefined && resolved < MEMBER_RESOLVE_CAP) {
        resolved++;
        try {
          const full = (await this.request("completionItem/resolve", item)) as { documentation?: unknown };
          documentation = documentationText(full?.documentation);
        } catch {
          // resolve failed: the member stays, signature-less
        }
      }
      members.push(toCsCompletionMember(label, documentation, kind, detail));
    }
    return members;
  }

  async hoverSurface(cursor: SourceCursor): Promise<HoverSurface | undefined> {
    if (this.lazyOpen) {
      this.ensureOpen(cursor.uri);
    }
    const result = (await this.request("textDocument/hover", {
      textDocument: { uri: cursor.uri },
      position: { line: cursor.line, character: cursor.character },
    })) as { contents?: unknown } | null;
    if (!result || result.contents === undefined || result.contents === null) {
      return undefined;
    }
    const parsed = parseCsHover(hoverMarkdown(result.contents));
    if (parsed !== undefined) {
      return parsed;
    }
    return parsePlaintextHover(result.contents);
  }

  async definition(cursor: SourceCursor): Promise<DefinitionLocation | undefined> {
    if (this.lazyOpen) {
      this.ensureOpen(cursor.uri);
    }
    const result = await this.request("textDocument/definition", {
      textDocument: { uri: cursor.uri },
      position: { line: cursor.line, character: cursor.character },
    });
    const loc = (Array.isArray(result) ? result[0] : result) as
      | { uri?: string; range?: LspRange; targetUri?: string; targetRange?: LspRange; targetSelectionRange?: LspRange }
      | undefined;
    if (!loc) {
      return undefined;
    }
    const uri = loc.uri ?? loc.targetUri;
    // Prefer the selection range (the name) over the full range (which spans the
    // decompiled type incl. its leading doc/attributes) — same LocationLink
    // lesson as the product transports.
    const range = loc.range ?? loc.targetSelectionRange ?? loc.targetRange;
    if (!uri || !range) {
      return undefined;
    }
    return {
      uri,
      range: {
        startLine: range.start.line,
        startCharacter: range.start.character,
        endLine: range.end.line,
        endCharacter: range.end.character,
      },
    };
  }

  // Where the workspace uses the symbol under the cursor. Roslyn only searches
  // the projects `project/open` loaded, so a caller that opened one project of a
  // solution gets that project's call sites and no others — the same
  // single-project blindness that makes a cross-project surface resolve empty,
  // and the same fix (open both).
  //
  // THE COST IS A FLOOR, NOT A SIZE. Measured warm on a loaded server: a query
  // that finds NOTHING answers in ~1ms, and a query that finds anything answers
  // in ~503ms whether it found 4 locations or 26, with hover at the same cursor
  // still at ~1ms. That is Roslyn batching its streaming find-references flush,
  // not work proportional to the answer, and no request parameter shortens it.
  // A caller inside a sub-200ms budget therefore cannot spend this leg on C#
  // synchronously at all; it has to be resolved off the keystroke path or not at
  // all. The other four languages are single-digit ms warm.
  //
  // Roslyn honors `includeDeclaration` itself, so nothing is filtered here.
  async references(cursor: SourceCursor, query?: ReferenceQuery): Promise<ReferenceLocation[]> {
    try {
      // Inside the guard, not above it. `ensureOpen` reads a file and writes to
      // a child's stdin, and neither throws today, but "this leg never throws"
      // should rest on the leg rather than on a helper staying well behaved.
      if (this.lazyOpen) {
        this.ensureOpen(cursor.uri);
      }
      const reply = await this.request("textDocument/references", {
        textDocument: { uri: cursor.uri },
        position: { line: cursor.line, character: cursor.character },
        context: { includeDeclaration: query?.includeDeclaration === true },
      });
      return toReferenceLocations(reply, query?.maxResults);
    } catch {
      return [];
    }
  }

  // Always dark for C# (metadata-as-source carries no example): resolves
  // undefined WITHOUT sending any LSP request.
  async example(_cursor: SourceCursor, _prefer?: string): Promise<string | undefined> {
    return undefined;
  }

  async qualifyImport(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    if (this.lazyOpen) {
      this.ensureOpen(cursor.uri);
    }
    const actions = await this.codeActionsAt(cursor);
    // Prefer the fully-qualify action (the in-span rewrite) over the "using"
    // auto-import; ambiguity counts DISTINCT titles (the namespace), so two
    // namespaces resolving the name yield nothing rather than an arbitrary pick.
    const qualify = actions.filter((a) => typeof a.title === "string" && isCsFullyQualifyTitle(a.title));
    if (new Set(qualify.map((a) => a.title)).size !== 1) {
      return undefined;
    }
    let chosen = qualify[0];
    if (!chosen.edit && chosen.data !== undefined) {
      try {
        chosen = (await this.request("codeAction/resolve", chosen)) as typeof chosen;
      } catch {
        return undefined;
      }
    }
    return firstEditOf(chosen.edit);
  }

  // The out-of-span auto-import leg: Roslyn's AddImport `using X;` action for an
  // unimported-but-reachable type. Its title carries a space+semicolon, so
  // isCsFullyQualifyTitle rejects it (that path owns the in-span fully-qualify);
  // the SEPARATE recognizer isCsAddImportAction keys on the structured AddImport
  // CustomTag. The resolved edit inserts the using at the top of the file (line
  // 0), OUTSIDE the function span — the caller routes it through
  // offerOutOfSpanImport. Ambiguity (two namespaces' using actions) counts
  // DISTINCT titles and yields nothing rather than an arbitrary pick.
  async importAction(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    if (this.lazyOpen) {
      this.ensureOpen(cursor.uri);
    }
    const actions = await this.codeActionsAt(cursor);
    const imports = actions.filter((a) => isCsAddImportAction(a));
    if (new Set(imports.map((a) => a.title)).size !== 1) {
      return undefined;
    }
    let chosen = imports[0];
    if (!chosen.edit && chosen.data !== undefined) {
      try {
        chosen = (await this.request("codeAction/resolve", chosen)) as typeof chosen;
      } catch {
        return undefined;
      }
    }
    return firstEditOf(chosen.edit);
  }

  // The raw quickfix list at the identifier around `cursor`. Shared by
  // importAction and exposed for the live recognizer oracle (this is the test
  // transport; rawCodeActionsForTest lets the blind suite prove
  // isCsAddImportAction over the REAL action shapes, never a hand-built fake).
  private async codeActionsAt(
    cursor: SourceCursor,
  ): Promise<Array<{ title?: string; edit?: LspWorkspaceEdit; data?: unknown }>> {
    const range = this.identifierRange(cursor);
    const raw = await this.request("textDocument/codeAction", {
      textDocument: { uri: cursor.uri },
      range,
      context: { diagnostics: [], only: ["quickfix"] },
    });
    return (Array.isArray(raw) ? raw : []) as Array<{ title?: string; edit?: LspWorkspaceEdit; data?: unknown }>;
  }

  /** TEST ONLY: the raw quickfix action list at a cursor, so the live blind
   *  oracle can assert isCsAddImportAction's discrimination over real Roslyn
   *  shapes. Not part of the SurfaceExtractor contract. */
  async rawCodeActionsForTest(cursor: SourceCursor): Promise<Array<{ title?: string; data?: unknown }>> {
    if (this.lazyOpen) {
      this.ensureOpen(cursor.uri);
    }
    return this.codeActionsAt(cursor);
  }

  async membersOfType(defCursor: SourceCursor): Promise<CompletionMember[]> {
    if (this.lazyOpen) {
      this.ensureOpen(defCursor.uri);
    }
    // documentSymbol is AST-syntactic (available once the file is open). With
    // hierarchicalDocumentSymbolSupport advertised Roslyn returns the nested
    // DocumentSymbol[] the shared descent needs; the C# builder reduces the
    // " : Type"-suffixed names to bare identifiers. NO object-statics filter:
    // documentSymbol is declared-only, so a name filter would only delete the
    // developer's OWN ToString/Equals/GetHashCode overrides.
    const symbols = await this.request("textDocument/documentSymbol", {
      textDocument: { uri: defCursor.uri },
    });
    // The wrong-tree refusal, the product transport's sibling. A definition
    // answer at the REFERENCE's own position lands wherever the reference was
    // written - a method body, or a declaration HEAD (a base list, a primary
    // constructor parameter, a constraint, an attribute); the descent would
    // then hand back the ENCLOSING class as if it were the named type. Refuse
    // instead. A member site sits on no identifier and is not refused, and
    // neither is a C# syntax word.
    const lineText = this.readTextReadOnly(defCursor.uri)?.split("\n")[defCursor.line];
    if (resolutionReachedWrongTree(symbols, defCursor, csLspSymbolRole, lineText)) {
      return [];
    }
    return membersFromDocumentSymbols(symbols, defCursor, csLspSymbolRole, (label, detail, kind) =>
      toCsSymbolMember(label, detail !== undefined && detail.trim().length > 0 ? detail : label, kind),
    );
  }


  /** The raw hierarchical documentSymbol tree for a file. ORACLE/RIG ONLY and
   *  deliberately not on the `SurfaceExtractor` contract - no product code reads
   *  a symbol tree off an extractor, it gets one from
   *  `vscode.executeDocumentSymbolProvider`.
   *
   *  It exists because the measurement rig has no vscode command API, and
   *  `resolvePrefill`'s RECEIVER leg reads `resolved.symbols` and degrades to
   *  nothing without it - which is how every arm this project has run measured a
   *  dark receiver leg while the channel said nothing.
   *
   *  KIND NUMBERING IS THE LSP'S, not vscode's; the two differ by one. */
  /** The raw hierarchical documentSymbol tree for a file (LSP kind numbering). */
  async documentSymbols(uri: string): Promise<unknown> {
    if (this.lazyOpen) {
      this.ensureOpen(uri);
    }
    return this.request("textDocument/documentSymbol", { textDocument: { uri } });
  }

  /** Backward-compatible alias for `documentSymbols(uri)`. */
  async documentSymbolsForTest(uri: string): Promise<unknown> {
    return this.documentSymbols(uri);
  }

  /** Raw `workspace/symbol` LSP query for CLI-side C# addressing. */
  async workspaceSymbols(query: string): Promise<unknown> {
    const raw = await this.request("workspace/symbol", { query });
    return Array.isArray(raw) ? raw : [];
  }

  supportsCallHierarchy(): boolean {
    return this.callHierarchySupported;
  }

  async prepareCallHierarchy(cursor: SourceCursor): Promise<CallHierarchyItem[]> {
    if (this.lazyOpen) {
      this.ensureOpen(cursor.uri);
    }
    const raw = await this.request("textDocument/prepareCallHierarchy", {
      textDocument: { uri: cursor.uri },
      position: { line: cursor.line, character: cursor.character },
    });
    return parseCallHierarchyItems(raw);
  }

  async incomingCalls(item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]> {
    const raw = await this.request("callHierarchy/incomingCalls", { item });
    return parseIncomingCalls(raw);
  }

  // The workspace-symbol resolution leg: a bare type NAME -> the cursor at its
  // definition's name token. Roslyn's workspace/symbol location.range is the
  // NAME token (proven against the live LS), so the returned cursor feeds
  // membersOfType / resolveCrossFileShape directly (identifierAt lands on the
  // type name). The fuzzy hit list is narrowed by selectCsTypeCursor to the
  // exact-name TYPE, preferring a workspace location.
  async resolveTypeCursorByName(name: string, hint?: TypeNameHint): Promise<SourceCursor | undefined> {
    const raw = await this.request("workspace/symbol", { query: name });
    const symbols = (Array.isArray(raw) ? raw : []) as Array<{
      name?: unknown;
      kind?: unknown;
      containerName?: unknown;
      location?: { uri?: unknown; range?: LspRange };
    }>;
    const candidates = symbols.flatMap((s) => {
      const uri = s.location?.uri;
      const start = s.location?.range?.start;
      if (typeof s.name !== "string" || typeof uri !== "string" || !start) {
        return [];
      }
      const containerName = typeof s.containerName === "string" ? s.containerName : "";
      return [{ name: s.name, role: csLspSymbolRole(s.kind), containerName, uri, line: start.line, character: start.character }];
    });
    // The hint is spent only on an ambiguity: an unambiguous name resolves
    // through the same selection, at the same cost, without hovering anything.
    return resolveCsTypeCursorWithHint(candidates, name, hint, async (cursor) => {
      try {
        return (await this.hoverSurface(cursor))?.signature;
      } catch {
        return undefined;
      }
    });
  }

  /** False once the Roslyn LS child has exited, errored, or been disposed. */
  isAlive(): boolean {
    return this.dead === undefined && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  dispose(): void {
    this.failAll(new Error("Roslyn LS disposed"));
    signalChild(this.proc);
    if (this.ownsLogDir) {
      try {
        fs.rmSync(this.logDir, { recursive: true, force: true });
      } catch {
        // best-effort log cleanup
      }
    }
  }

  /** Read buffer text from the tracked overlay, falling back to a read-only
   *  disk read when `lazyOpen === false` left the URI unopened. Never calls
   *  `ensureOpen` or mutates `texts`/`versions`. */
  private readTextReadOnly(uri: string): string | undefined {
    const open = this.texts.get(uri);
    if (open !== undefined) {
      return open;
    }
    if (!uri.startsWith("file:")) {
      return undefined;
    }
    try {
      return fs.readFileSync(fileURLToPath(uri), "utf8");
    } catch {
      return undefined;
    }
  }

  // The identifier word around the cursor, from the stored buffer text (or read-only disk text).
  private identifierRange(cursor: SourceCursor): LspRange {
    const line = this.readTextReadOnly(cursor.uri)?.split("\n")[cursor.line] ?? "";
    const isWord = (c: string) => /[A-Za-z0-9_]/.test(c);
    let start = cursor.character;
    while (start > 0 && isWord(line[start - 1])) {
      start--;
    }
    let end = cursor.character;
    while (end < line.length && isWord(line[end])) {
      end++;
    }
    return { start: { line: cursor.line, character: start }, end: { line: cursor.line, character: end } };
  }

  // ---- LSP transport ----

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.dead) {
      return Promise.reject(this.dead);
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`roslyn LS request timed out after ${REQUEST_TIMEOUT_MS}ms: ${method}`));
        }
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private send(message: unknown): void {
    if (this.dead !== undefined) {
      return;
    }
    const stdin = this.proc.stdin as { destroyed?: boolean; writable?: boolean; write(d: unknown): unknown } | undefined;
    if (stdin === undefined || stdin.destroyed === true || stdin.writable === false) {
      return;
    }
    const body = Buffer.from(JSON.stringify(message));
    try {
      stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
      stdin.write(body);
    } catch (err) {
      this.failAll(new Error(`roslyn LS stdin write error: ${err instanceof Error ? err.message : String(err)}`));
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const sep = this.buffer.indexOf("\r\n\r\n");
      if (sep < 0) {
        return;
      }
      const header = this.buffer.subarray(0, sep).toString("ascii");
      const match = /Content-Length: (\d+)/i.exec(header);
      if (!match) {
        this.buffer = this.buffer.subarray(sep + 4);
        continue;
      }
      const length = Number(match[1]);
      if (this.buffer.length < sep + 4 + length) {
        return; // wait for the rest of the body
      }
      const body = this.buffer.subarray(sep + 4, sep + 4 + length).toString("utf8");
      this.buffer = this.buffer.subarray(sep + 4 + length);
      this.dispatch(JSON.parse(body));
    }
  }

  private dispatch(message: LspMessage): void {
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const waiting = this.pending.get(message.id as number);
      if (waiting) {
        this.pending.delete(message.id as number);
        clearTimeout(waiting.timer);
        if (message.error !== undefined) {
          waiting.reject(new Error(`roslyn LS error for ${String(message.id)}: ${JSON.stringify(message.error)}`));
        } else {
          waiting.resolve(message.result);
        }
      }
      return;
    }
    if (message.id !== undefined && message.method !== undefined) {
      // Server-to-client request. Must reply or Roslyn can stall: an array of
      // setting values for a configuration pull (null for defaults, `false` for
      // automatic restore when `disableAutomaticRestore` is set), null for
      // everything else (registerCapability, the refresh requests).
      const result =
        message.method === "workspace/configuration"
          ? ((message.params as { items?: Array<{ section?: unknown }> })?.items ?? []).map((item) =>
              this.disableAutomaticRestore &&
              (item?.section === "projects.dotnet_enable_automatic_restore" ||
                item?.section === "dotnet.projects.enableAutomaticRestore")
                ? false
                : null,
            )
          : null;
      this.send({ jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (message.method === "workspace/projectInitializationComplete") {
      this.projectInitialized = true;
      this.projectInitializedAt ??= Date.now();
      return;
    }
    if (message.method === "$/progress") {
      const params = message.params;
      if (params !== null && typeof params === "object") {
        const p = params as { token?: unknown; value?: unknown };
        if (
          (typeof p.token === "number" || typeof p.token === "string") &&
          p.value !== null &&
          typeof p.value === "object"
        ) {
          const val = p.value as { kind?: unknown; title?: unknown };
          const tokenKey = `${typeof p.token}:${String(p.token)}`;
          if (
            val.kind === "begin" &&
            typeof val.title === "string" &&
            /\brestore\b/i.test(val.title)
          ) {
            this.activeRestoreTokens.add(tokenKey);
          } else if (val.kind === "end") {
            this.activeRestoreTokens.delete(tokenKey);
          }
        }
      }
    }
  }
}

// The minimal single-range incremental change turning `oldText` into `newText`:
// the differing middle, in oldText coordinates. A common prefix and suffix are
// stripped so a one-line edit sends a one-line change, not a whole-file replace.
function incrementalChange(oldText: string, newText: string): { range: LspRange; text: string } {
  let start = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (start < minLen && oldText[start] === newText[start]) {
    start++;
  }
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return {
    range: { start: positionAt(oldText, start), end: positionAt(oldText, oldEnd) },
    text: newText.slice(start, newEnd),
  };
}

function positionAt(text: string, offset: number): { line: number; character: number } {
  const bounded = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < bounded; i++) {
    if (text[i] === "\n") {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: bounded - lineStart };
}

// LSP documentation is a string or MarkupContent { value }; undefined when
// absent (an unresolved item), which csSignatureFromDocumentation reads as "no
// signature yet".
function documentationText(doc: unknown): string | undefined {
  if (typeof doc === "string") {
    return doc;
  }
  if (doc && typeof doc === "object" && typeof (doc as { value?: unknown }).value === "string") {
    return (doc as { value: string }).value;
  }
  return undefined;
}

// Roslyn hover contents is MarkupContent { value } or a MarkedString/string, or
// an array of them. Collect the markdown for parseCsHover.
function hoverMarkdown(contents: unknown): string {
  const parts = Array.isArray(contents) ? contents : [contents];
  return parts
    .map((c) => (typeof c === "string" ? c : (c as { value?: unknown })?.value))
    .filter((v): v is string => typeof v === "string")
    .join("\n\n");
}

// Honor explicit LSP MarkupContent { kind: "plaintext", value } replies matching
// the `hover.contentFormat: ["markdown", "plaintext"]` capability advertised in
// `initialize`, without weakening fenceless markdown degradation.
function parsePlaintextHover(contents: unknown): HoverSurface | undefined {
  if (contents === null || typeof contents !== "object" || Array.isArray(contents)) {
    return undefined;
  }
  const mc = contents as { kind?: unknown; value?: unknown };
  if (mc.kind !== "plaintext" || typeof mc.value !== "string") {
    return undefined;
  }
  const lines = mc.value.split(/\r?\n/);
  let sigIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) {
      sigIdx = i;
      break;
    }
  }
  if (sigIdx < 0) {
    return undefined;
  }
  const signature = lines[sigIdx].trim();
  const doc = lines
    .slice(sigIdx + 1)
    .join("\n")
    .trim();
  return doc.length > 0 ? { signature, doc } : { signature };
}

// The first text edit in a workspace edit, as a transport-neutral QualifyEdit.
// The fully-qualify action carries exactly one in-span edit; pull it from either
// the documentChanges or the changes form.
function firstEditOf(edit: LspWorkspaceEdit | undefined): QualifyEdit | undefined {
  if (!edit) {
    return undefined;
  }
  let te: LspTextEdit | undefined;
  if (edit.documentChanges) {
    te = edit.documentChanges.flatMap((c) => c.edits ?? [])[0];
  } else if (edit.changes) {
    te = Object.values(edit.changes).flat()[0];
  }
  if (!te) {
    return undefined;
  }
  return {
    range: {
      startLine: te.range.start.line,
      startCharacter: te.range.start.character,
      endLine: te.range.end.line,
      endCharacter: te.range.end.character,
    },
    newText: te.newText,
  };
}

function pathToUri(fsPath: string): string {
  return pathToFileURL(fsPath).href;
}

function toFileUri(pathOrUri: string): string {
  return pathOrUri.startsWith("file://") ? pathOrUri : pathToFileURL(pathOrUri).href;
}

function sameFileUri(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (!a.startsWith("file:") || !b.startsWith("file:")) {
    return false;
  }
  try {
    const pa = path.resolve(fileURLToPath(a));
    const pb = path.resolve(fileURLToPath(b));
    return process.platform === "win32" ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
  } catch {
    return false;
  }
}

interface CsToken {
  kind: "ident" | "punct" | "other";
  text: string;
  escaped: boolean;
}

const CS_NON_TYPE_NAME_KEYWORDS = new Set([
  "abstract", "as", "base", "bool", "break", "byte", "case", "catch", "char",
  "checked", "class", "const", "continue", "decimal", "default", "delegate",
  "do", "double", "else", "enum", "event", "explicit", "extern", "false",
  "finally", "fixed", "float", "for", "foreach", "goto", "if", "implicit",
  "in", "int", "interface", "internal", "is", "lock", "long", "namespace",
  "new", "null", "object", "operator", "out", "override", "params", "private",
  "protected", "public", "readonly", "ref", "return", "sbyte", "sealed",
  "short", "sizeof", "stackalloc", "static", "string", "struct", "switch",
  "this", "throw", "true", "try", "typeof", "uint", "ulong", "unchecked",
  "unsafe", "ushort", "using", "virtual", "void", "volatile", "where", "while",
]);

const CS_TYPE_FOLLOW_PUNCTS = new Set(["{", ";", ":", "<", "("]);
const MAX_INTERPOLATION_DEPTH = 16;

function isCsNewline(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x85 || code === 0x2028 || code === 0x2029;
}

function isCsHorizWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0b || code === 0x0c || code === 0xa0 || code === 0xfeff;
}

function isCsIdentStart(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    (code >= 0x80 && !isCsNewline(code) && !isCsHorizWhitespace(code))
  );
}

function isCsIdentPart(code: number): boolean {
  return isCsIdentStart(code) || (code >= 0x30 && code <= 0x39);
}

function skipCsLineComment(source: string, i: number): number {
  i += 2;
  while (i < source.length && !isCsNewline(source.charCodeAt(i))) {
    i++;
  }
  return i;
}

function skipCsBlockComment(source: string, i: number): number {
  i += 2;
  while (i + 1 < source.length) {
    if (source.charCodeAt(i) === 0x2a && source.charCodeAt(i + 1) === 0x2f) {
      return i + 2;
    }
    i++;
  }
  return source.length;
}

function skipCsCharLiteral(source: string, i: number): number {
  i += 1;
  while (i < source.length) {
    const c = source.charCodeAt(i);
    if (c === 0x5c) {
      i = Math.min(source.length, i + 2);
      continue;
    }
    if (c === 0x27) {
      return i + 1;
    }
    if (isCsNewline(c)) {
      return i;
    }
    i++;
  }
  return i;
}

function skipCsInterpolationHole(
  source: string,
  i: number,
  closeBraceCount: number,
  allowFormatNewline: boolean,
  depth: number,
): number {
  if (depth > MAX_INTERPOLATION_DEPTH) {
    return i;
  }
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  while (i < source.length) {
    const skipped = trySkipCsCommentOrLiteral(source, i, depth);
    if (skipped > i) {
      i = skipped;
      continue;
    }
    const c = source.charCodeAt(i);
    if (c === 0x28) {
      paren++;
      i++;
      continue;
    }
    if (c === 0x29) {
      if (paren > 0) {
        paren--;
      }
      i++;
      continue;
    }
    if (c === 0x5b) {
      bracket++;
      i++;
      continue;
    }
    if (c === 0x5d) {
      if (bracket > 0) {
        bracket--;
      }
      i++;
      continue;
    }
    if (c === 0x7b) {
      brace++;
      i++;
      continue;
    }
    if (c === 0x7d) {
      if (brace > 0) {
        brace--;
        i++;
        continue;
      }
      if (paren === 0 && bracket === 0) {
        let run = 0;
        while (i + run < source.length && source.charCodeAt(i + run) === 0x7d) {
          run++;
        }
        if (run >= closeBraceCount) {
          return i + closeBraceCount;
        }
        i += run;
        continue;
      }
      i++;
      continue;
    }
    // Top-level `:` (excluding `::` alias qualifiers) introduces a literal
    // format string up to the closing brace(s), so quotes inside formats like
    // `{d:HH'h'mm}` cannot open an unclosed char literal.
    if (c === 0x3a && paren === 0 && bracket === 0 && brace === 0) {
      if (source.charCodeAt(i + 1) === 0x3a) {
        i += 2;
        continue;
      }
      i++;
      while (i < source.length) {
        if (source.charCodeAt(i) === 0x7d) {
          let run = 0;
          while (i + run < source.length && source.charCodeAt(i + run) === 0x7d) {
            run++;
          }
          if (run >= closeBraceCount) {
            return i + closeBraceCount;
          }
          i += run;
          continue;
        }
        if (!allowFormatNewline && isCsNewline(source.charCodeAt(i))) {
          return i;
        }
        i++;
      }
      return i;
    }
    i++;
  }
  return i;
}

function skipCsRegularString(source: string, i: number, interpolated: boolean, depth: number): number {
  i += 1;
  while (i < source.length) {
    const c = source.charCodeAt(i);
    if (c === 0x5c) {
      i = Math.min(source.length, i + 2);
      continue;
    }
    if (c === 0x22) {
      return i + 1;
    }
    if (isCsNewline(c)) {
      return i;
    }
    if (interpolated && c === 0x7b) {
      if (source.charCodeAt(i + 1) === 0x7b) {
        i += 2;
        continue;
      }
      i = skipCsInterpolationHole(source, i + 1, 1, false, depth + 1);
      continue;
    }
    if (interpolated && c === 0x7d && source.charCodeAt(i + 1) === 0x7d) {
      i += 2;
      continue;
    }
    i++;
  }
  return i;
}

function skipCsVerbatimString(source: string, i: number, interpolated: boolean, depth: number): number {
  i += 1;
  while (i < source.length) {
    const c = source.charCodeAt(i);
    if (c === 0x22) {
      if (source.charCodeAt(i + 1) === 0x22) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    if (interpolated && c === 0x7b) {
      if (source.charCodeAt(i + 1) === 0x7b) {
        i += 2;
        continue;
      }
      i = skipCsInterpolationHole(source, i + 1, 1, true, depth + 1);
      continue;
    }
    if (interpolated && c === 0x7d && source.charCodeAt(i + 1) === 0x7d) {
      i += 2;
      continue;
    }
    i++;
  }
  return i;
}

function skipCsRawString(
  source: string,
  i: number,
  dollarCount: number,
  quoteCount: number,
  depth: number,
): number {
  while (i < source.length) {
    const c = source.charCodeAt(i);
    if (c === 0x22) {
      let run = 0;
      while (i + run < source.length && source.charCodeAt(i + run) === 0x22) {
        run++;
      }
      i += run;
      if (run >= quoteCount) {
        return i;
      }
      continue;
    }
    if (dollarCount > 0 && c === 0x7b) {
      let run = 0;
      while (i + run < source.length && source.charCodeAt(i + run) === 0x7b) {
        run++;
      }
      i += run;
      if (run >= dollarCount) {
        i = skipCsInterpolationHole(source, i, dollarCount, true, depth + 1);
      }
      continue;
    }
    i++;
  }
  return i;
}

function trySkipCsCommentOrLiteral(source: string, i: number, depth: number): number {
  const c = source.charCodeAt(i);
  if (c === 0x2f) {
    const next = source.charCodeAt(i + 1);
    if (next === 0x2f) {
      return skipCsLineComment(source, i);
    }
    if (next === 0x2a) {
      return skipCsBlockComment(source, i);
    }
    return -1;
  }
  if (c === 0x27) {
    return skipCsCharLiteral(source, i);
  }
  if (c === 0x22 || c === 0x24) {
    let dollars = 0;
    while (i + dollars < source.length && source.charCodeAt(i + dollars) === 0x24) {
      dollars++;
    }
    if (source.charCodeAt(i + dollars) === 0x22) {
      let quotes = 0;
      while (i + dollars + quotes < source.length && source.charCodeAt(i + dollars + quotes) === 0x22) {
        quotes++;
      }
      if (quotes >= 3) {
        return skipCsRawString(source, i + dollars + quotes, dollars, quotes, depth);
      }
      if (dollars === 1) {
        return skipCsRegularString(source, i + 1, true, depth);
      }
      if (dollars === 0) {
        return skipCsRegularString(source, i, false, depth);
      }
    }
    if (dollars === 1 && source.charCodeAt(i + 1) === 0x40 && source.charCodeAt(i + 2) === 0x22) {
      return skipCsVerbatimString(source, i + 2, true, depth);
    }
    return -1;
  }
  if (c === 0x40) {
    const next = source.charCodeAt(i + 1);
    if (next === 0x22) {
      return skipCsVerbatimString(source, i + 1, false, depth);
    }
    if (next === 0x24 && source.charCodeAt(i + 2) === 0x22) {
      return skipCsVerbatimString(source, i + 2, true, depth);
    }
  }
  return -1;
}

/** Single-pass C# lexer skipping comments, preprocessor directive lines, char
 *  literals, and regular/interpolated/verbatim/raw string literals. */
function lexCsTokens(source: string): CsToken[] {
  const tokens: CsToken[] = [];
  let i = 0;
  let atLineStart = true;

  while (i < source.length) {
    const c = source.charCodeAt(i);
    if (isCsNewline(c)) {
      atLineStart = true;
      i++;
      continue;
    }
    if (isCsHorizWhitespace(c)) {
      i++;
      continue;
    }
    if (atLineStart && c === 0x23) {
      // Preprocessor directive lines (`#region`, `#pragma`, `#if`, etc.) run to EOL.
      i++;
      while (i < source.length && !isCsNewline(source.charCodeAt(i))) {
        i++;
      }
      continue;
    }

    const skipped = trySkipCsCommentOrLiteral(source, i, 0);
    if (skipped > i) {
      atLineStart = false;
      i = skipped;
      continue;
    }

    atLineStart = false;

    // Verbatim identifier (`@class`, `@MyType`).
    if (c === 0x40 && i + 1 < source.length && isCsIdentStart(source.charCodeAt(i + 1))) {
      const start = i + 1;
      let end = start + 1;
      while (end < source.length && isCsIdentPart(source.charCodeAt(end))) {
        end++;
      }
      tokens.push({ kind: "ident", text: source.slice(start, end), escaped: true });
      i = end;
      continue;
    }

    if (isCsIdentStart(c)) {
      const start = i;
      let end = i + 1;
      while (end < source.length && isCsIdentPart(source.charCodeAt(end))) {
        end++;
      }
      tokens.push({ kind: "ident", text: source.slice(start, end), escaped: false });
      i = end;
      continue;
    }

    if (c >= 0x30 && c <= 0x39) {
      let end = i + 1;
      while (end < source.length && isCsIdentPart(source.charCodeAt(end))) {
        end++;
      }
      tokens.push({ kind: "other", text: source.slice(i, end), escaped: false });
      i = end;
      continue;
    }

    if (c === 0x3a && source.charCodeAt(i + 1) === 0x3a) {
      tokens.push({ kind: "punct", text: "::", escaped: false });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", text: source[i], escaped: false });
    i++;
  }

  return tokens;
}

function isCsPunct(tok: CsToken | undefined, text: string): boolean {
  return tok !== undefined && tok.kind === "punct" && tok.text === text;
}

function isCsKeyword(tok: CsToken | undefined, text: string): boolean {
  return tok !== undefined && tok.kind === "ident" && !tok.escaped && tok.text === text;
}

function isCsValidTypeName(tok: CsToken | undefined): tok is CsToken {
  return tok !== undefined && tok.kind === "ident" && (tok.escaped || !CS_NON_TYPE_NAME_KEYWORDS.has(tok.text));
}

function skipBalancedTokens(tokens: readonly CsToken[], start: number, open: string, close: string): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    if (isCsPunct(tokens[i], open)) {
      depth++;
    } else if (isCsPunct(tokens[i], close)) {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

/** Parse the declared delegate identifier from a C# `delegate` declaration,
 *  skipping `ref [readonly]` and arbitrary return types (generics, nullable,
 *  arrays, pointers, tuples, function pointers) while rejecting anonymous
 *  `delegate (...) { ... }` expressions and `delegate*<...>` types. */
function parseCsDelegateDeclName(tokens: readonly CsToken[], delegateIdx: number): string | undefined {
  let i = delegateIdx + 1;
  if (isCsKeyword(tokens[i], "ref")) {
    i++;
    if (isCsKeyword(tokens[i], "readonly")) {
      i++;
    }
  }

  if (isCsPunct(tokens[i], "(")) {
    const next = skipBalancedTokens(tokens, i, "(", ")");
    if (next < 0) {
      return undefined;
    }
    i = next;
  } else if (isCsKeyword(tokens[i], "delegate") && isCsPunct(tokens[i + 1], "*")) {
    i += 2;
    if (isCsKeyword(tokens[i], "managed") || isCsKeyword(tokens[i], "unmanaged")) {
      i++;
      if (isCsPunct(tokens[i], "[")) {
        const next = skipBalancedTokens(tokens, i, "[", "]");
        if (next < 0) {
          return undefined;
        }
        i = next;
      }
    }
    if (!isCsPunct(tokens[i], "<")) {
      return undefined;
    }
    const next = skipBalancedTokens(tokens, i, "<", ">");
    if (next < 0) {
      return undefined;
    }
    i = next;
  } else if (tokens[i]?.kind === "ident") {
    i++;
    if (isCsPunct(tokens[i], "::")) {
      i++;
      if (tokens[i]?.kind !== "ident") {
        return undefined;
      }
      i++;
    }
    if (isCsPunct(tokens[i], "<")) {
      const next = skipBalancedTokens(tokens, i, "<", ">");
      if (next < 0) {
        return undefined;
      }
      i = next;
    }
    while (isCsPunct(tokens[i], ".")) {
      i++;
      if (tokens[i]?.kind !== "ident") {
        return undefined;
      }
      i++;
      if (isCsPunct(tokens[i], "<")) {
        const next = skipBalancedTokens(tokens, i, "<", ">");
        if (next < 0) {
          return undefined;
        }
        i = next;
      }
    }
  } else {
    return undefined;
  }

  // Return-type suffixes: nullable `?`, pointer `*`, array rank `[...]`.
  for (;;) {
    if (isCsPunct(tokens[i], "?") || isCsPunct(tokens[i], "*")) {
      i++;
    } else if (isCsPunct(tokens[i], "[")) {
      const next = skipBalancedTokens(tokens, i, "[", "]");
      if (next < 0) {
        return undefined;
      }
      i = next;
    } else {
      break;
    }
  }

  const nameTok = tokens[i];
  if (!isCsValidTypeName(nameTok)) {
    return undefined;
  }
  let after = i + 1;
  if (isCsPunct(tokens[after], "<")) {
    after = skipBalancedTokens(tokens, after, "<", ">");
    if (after < 0) {
      return undefined;
    }
  }
  return isCsPunct(tokens[after], "(") ? nameTok.text : undefined;
}

/** Extract the first declared C# type identifier (`class`, `struct`,
 *  `interface`, `enum`, `record`, or `delegate`) from a newly created `.cs`
 *  source file so `notifyWatchedFilesAndSettle` can probe `workspace/symbol`. */
function firstCsTypeDeclName(source: string): string | undefined {
  const tokens = lexCsTokens(source);
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind === "punct") {
      if (tok.text === "(") {
        parenDepth++;
      } else if (tok.text === ")") {
        if (parenDepth > 0) {
          parenDepth--;
        }
      } else if (tok.text === "[") {
        bracketDepth++;
      } else if (tok.text === "]") {
        if (bracketDepth > 0) {
          bracketDepth--;
        }
      }
      continue;
    }

    if (parenDepth !== 0 || bracketDepth !== 0 || tok.kind !== "ident" || tok.escaped) {
      continue;
    }

    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (prev?.kind === "punct" && (prev.text === "." || prev.text === ":" || prev.text === "::")) {
      continue;
    }

    if (tok.text === "class" || tok.text === "struct" || tok.text === "interface" || tok.text === "enum") {
      const nameTok = tokens[i + 1];
      const afterTok = tokens[i + 2];
      if (isCsValidTypeName(nameTok) && afterTok?.kind === "punct" && CS_TYPE_FOLLOW_PUNCTS.has(afterTok.text)) {
        return nameTok.text;
      }
      continue;
    }

    if (tok.text === "record") {
      let nameIdx = i + 1;
      if (isCsKeyword(tokens[nameIdx], "class") || isCsKeyword(tokens[nameIdx], "struct")) {
        nameIdx++;
      }
      const nameTok = tokens[nameIdx];
      const afterTok = tokens[nameIdx + 1];
      if (isCsValidTypeName(nameTok) && afterTok?.kind === "punct" && CS_TYPE_FOLLOW_PUNCTS.has(afterTok.text)) {
        return nameTok.text;
      }
      continue;
    }

    if (tok.text === "delegate") {
      const delName = parseCsDelegateDeclName(tokens, i);
      if (delName !== undefined) {
        return delName;
      }
    }
  }
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const OFFLINE_RESTORE_ENV_KEYS = new Set([
  "restoreconfigfile",
  "restoresources",
  "restoreadditionalprojectsources",
  "nugetaudit",
  "msbuilddisablenodereuse",
  "dotnet_cli_do_not_use_msbuild_server",
]);

/** Build a child environment that forces MSBuild/NuGet restore strictly offline
 *  while preserving local SDK targeting-pack resolution and `NUGET_PACKAGES`.
 *  Disabling MSBuild node reuse and the shared MSBuild server prevents a
 *  reused worker from reading a deleted `offline.nuget.config` from a prior
 *  session or inheriting online feeds from a pre-existing host node. */
function buildOfflineRestoreEnv(baseEnv: NodeJS.ProcessEnv, offlineNugetConfig: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!OFFLINE_RESTORE_ENV_KEYS.has(key.toLowerCase())) {
      env[key] = value;
    }
  }
  env.RestoreConfigFile = offlineNugetConfig;
  env.RestoreSources = "";
  env.RestoreAdditionalProjectSources = "";
  env.NuGetAudit = "false";
  env.MSBUILDDISABLENODEREUSE = "1";
  env.DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER = "1";
  return env;
}
