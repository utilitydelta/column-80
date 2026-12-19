/**
 * `c80 verify <file>` — the zero-LSP leg of the CLI. Runs the language's
 * `CompilerOracle` and maps its diagnostics into the frozen wire envelope.
 *
 * Zero-LSP is the invariant: plain `verify` never starts a language server and
 * never touches `c80d`. `--remediate` layers the LSP surface on top of exactly
 * this oracle result.
 */
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import { randomUUID } from "crypto";
import {
  Diagnostic,
  GoOracle,
  RustOracle,
  TsOracle,
  runOracleCheck,
  type CheckCommand,
  type CompilerOracle,
  type OracleCheckResult,
  type RunCommandFn,
  type RunCommandResult,
} from "../../core/compilerOracle";
import { CsOracle } from "../../core/csOracle";
import { PyOracle } from "../../core/pyOracle";
import { ensureDaemon, requestWithRetry } from "../daemonClient";
import { languageForFile } from "../language";
import { canonicalRoot, repoKey, repoRootFor, resolveCommandFilePath, runtimeDir, validateExplicitRoot } from "../paths";
import { projectRootForFile } from "../projectPool";
import { csharpWarningsFor } from "../roslynDiscovery";
import {
  classifyDiagnosticForLanguage,
  hallucinationLabel,
  loadRustCrateContext,
  localRustDefs,
  terminalPayloadFor,
  type RemediateReply,
} from "../remediateCore";
import {
  BatchVerifyItem,
  BatchVerifyResult,
  CliDiagnostic,
  CliEnvelope,
  CliErrorCode,
  CliRemediation,
  EXIT_DIAGNOSTICS,
  EXIT_OK,
  EXIT_REFUSAL,
  VerifyResult,
} from "../protocol";

export interface VerifyOptions {
  file: string;
  /** Optional multi-file target list (`files.length >= 2` runs batch mode). */
  files?: readonly string[];
  /** Repository/workspace root the CLI resolved; used for bare Python roots. */
  workspaceRoot: string;
  /** Explicit `--root <dir>` workspace override, if supplied. */
  root?: string;
  remediate: boolean;
  json: boolean;
  /** Do not wait for a cold daemon extractor to finish indexing. */
  noWait?: boolean;
  /** Milliseconds to wait for cold indexing during `--remediate`. */
  waitReadyMs?: number;
  /** Epoch ms at process start, for the cold-start measurement. */
  processStartMs?: number;
  /** Optional test seam overriding compiler command execution. */
  runCommand?: RunCommandFn;
}

export interface CommandOutcome {
  exitCode: number;
  envelope: CliEnvelope<VerifyResult | BatchVerifyResult>;
  /** Human-readable rendering for the non-JSON path. */
  text: string;
}

/** A canonical absolute path, tolerant of a missing file. */
function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** The one construction point for a CLI oracle. Python gets the workspace
 *  folder (and the target's own directory, so an absolute path from an
 *  unrelated cwd still has a valid bare root) so a marker-less tree is still
 *  checkable; C# gets a per-process run id so concurrent `c80 verify`
 *  invocations never share a SARIF file. */
function oracleForCli(
  languageId: string,
  workspaceRoot: string,
  targetDir: string,
): CompilerOracle | undefined {
  switch (languageId) {
    case "rust":
      return new RustOracle();
    case "typescript":
    case "typescriptreact":
    case "javascript":
    case "javascriptreact":
      return new TsOracle();
    case "go":
      return new GoOracle();
    case "python":
      return new PyOracle({ workspaceFolders: [...new Set([workspaceRoot, targetDir])] });
    case "csharp":
      return new CsOracle({ sarifRunId: randomUUID() });
    default:
      return undefined;
  }
}

/** The nearest ancestor directory holding `name`, or undefined. Used only to
 *  tell "no project at all" (honest inapplicable) from "project present but
 *  toolchain missing" (a refusal). */
function nearestAncestorFile(filePath: string, name: string): string | undefined {
  let dir = path.dirname(filePath);
  for (;;) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

const TS_FAMILY = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);
const DAEMON_LANGUAGES = new Set([
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
]);

function isValidQualifyEdit(value: unknown): value is { range: unknown; newText: string } {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const obj = value as { range?: unknown; newText?: unknown };
  return obj.range !== null && typeof obj.range === "object" && typeof obj.newText === "string";
}

function mapDiagnostic(
  diagnostic: Diagnostic,
  oracle: CompilerOracle,
  crateRoot: string,
  targetReal: string,
): CliDiagnostic {
  const span = diagnostic.spans.find((s) => s.isPrimary) ?? diagnostic.spans[0];
  if (span === undefined) {
    // A project-global diagnostic (tsc TS18003, Go's span-less verdicts) has
    // no location. 0/0 is the explicit "unlocated" sentinel; it must never be
    // passed off as a located error in the target file.
    return {
      file: targetReal,
      line: 0,
      column: 0,
      severity: diagnostic.level,
      ...(diagnostic.code !== undefined ? { code: diagnostic.code } : {}),
      message: diagnostic.message,
      rendered: diagnostic.rendered ?? diagnostic.message,
      inTargetFile: false,
    };
  }
  const resolved = oracle.resolveDiagnosticPath(crateRoot, span.fileName);
  const file = realPath(resolved);
  return {
    file,
    line: span.lineStart,
    column: span.columnStart,
    severity: diagnostic.level,
    ...(diagnostic.code !== undefined ? { code: diagnostic.code } : {}),
    message: diagnostic.message,
    rendered: diagnostic.rendered ?? diagnostic.message,
    inTargetFile: file === targetReal,
  };
}

function formatQualifyEdit(edit: { range: unknown; newText: string }): string {
  const r = edit.range as { start?: { line?: unknown; character?: unknown } } | null;
  const start = r?.start;
  const loc =
    start !== undefined && typeof start.line === "number" && typeof start.character === "number"
      ? ` (line ${start.line + 1}, col ${start.character + 1})`
      : "";
  return `qualifyEdit${loc}: ${edit.newText.trim()}`;
}

function textFor(result: VerifyResult): string {
  if (result.verdict === "clean") {
    const targetWarnings = result.diagnostics.filter((d) => d.inTargetFile && d.severity !== "error");
    if (targetWarnings.length === 0) {
      return `clean: ${result.file} (${result.languageId})`;
    }
    const plural = targetWarnings.length === 1 ? "warning" : "warnings";
    const warnLines = targetWarnings.map(
      (d) =>
        `${d.file}:${d.line}:${d.column} ${d.severity}${d.code !== undefined ? ` ${d.code}` : ""} ${d.message}`,
    );
    return `clean: ${result.file} (${result.languageId}) [${targetWarnings.length} ${plural}]\n${warnLines.join("\n")}`;
  }
  if (result.verdict === "inapplicable") {
    return `inapplicable: ${result.reason ?? result.file}`;
  }
  if (result.verdict === "crashed") {
    return `crashed: ${result.reason ?? result.file}`;
  }
  const errorDiags = result.diagnostics.filter((d) => d.severity === "error");
  const shown = errorDiags.length > 0 ? errorDiags : result.diagnostics;
  const lines = shown.map(
    (d) =>
      `${d.file}:${d.line}:${d.column} ${d.severity}${d.code !== undefined ? ` ${d.code}` : ""} ${d.message}`,
  );
  const base = lines.length > 0 ? lines.join("\n") : `errors: ${result.file}`;
  if (!result.remediation || result.remediation.length === 0) {
    return base;
  }
  const blocks: string[] = [];
  const seen = new Set<string>();
  for (const rem of result.remediation) {
    const editLine = rem.qualifyEdit !== undefined ? formatQualifyEdit(rem.qualifyEdit) : undefined;
    const key = `${rem.hallucinationClass}\u0000${rem.payload}\u0000${editLine ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const parts = [`[${rem.hallucinationClass}]`];
    if (rem.payload.trim().length > 0) {
      parts.push(rem.payload.trim());
    }
    if (editLine !== undefined) {
      parts.push(editLine);
    }
    blocks.push(parts.join("\n"));
  }
  if (blocks.length === 0) {
    return base;
  }
  return `${base}\n\n--- remediation ---\n${blocks.join("\n\n")}`;
}

const STALE_CORRUPT_LOCK_MS = 5_000;

/** Serialize concurrent `c80 verify` builds targeting the same C# project root
 *  without touching `c80d` (preserving `verify`'s zero-LSP invariant): MSBuild
 *  writes shared intermediates (`obj/*.assets.cache`, `bin/*.deps.json`) that
 *  fail with `MSB4018` / I/O errors when two `dotnet build` processes compile
 *  the same `.csproj` simultaneously. */
async function withCSharpVerifyLock<T>(projectRoot: string, fn: () => Promise<T>): Promise<T> {
  let lockPath: string;
  try {
    lockPath = path.join(runtimeDir(), `verify-${repoKey(projectRoot)}.lock`);
  } catch {
    return await fn();
  }
  const owner = `${process.pid}:${Date.now()}:${randomUUID()}`;
  const deadline = Date.now() + 60_000;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      let wrote = false;
      try {
        fs.writeFileSync(fd, owner, "utf8");
        wrote = true;
      } finally {
        fs.closeSync(fd);
        if (!wrote) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // best effort
          }
        }
      }
      acquired = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        return await fn();
      }
      try {
        const stat = fs.statSync(lockPath);
        const raw = fs.readFileSync(lockPath, "utf8").trim();
        const pid = Number(raw.split(":")[0]);
        if (Number.isInteger(pid) && pid > 1) {
          let alive = true;
          try {
            process.kill(pid, 0);
          } catch (killErr) {
            alive = (killErr as NodeJS.ErrnoException)?.code === "EPERM";
          }
          if (!alive && fs.readFileSync(lockPath, "utf8").trim() === raw) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // raced with another waiter
            }
            continue;
          }
        } else if (Date.now() - stat.mtimeMs > STALE_CORRUPT_LOCK_MS) {
          // A 0-byte or corrupt lockfile older than the grace window came from
          // a killed or broken creator rather than an in-flight write.
          const recheckRaw = fs.readFileSync(lockPath, "utf8").trim();
          const recheckStat = fs.statSync(lockPath);
          if (
            recheckRaw === raw &&
            recheckStat.mtimeMs === stat.mtimeMs &&
            recheckStat.size === stat.size &&
            recheckStat.ino === stat.ino
          ) {
            try {
              fs.unlinkSync(lockPath);
            } catch {
              // raced with another waiter
            }
            continue;
          }
        }
      } catch {
        // lock vanished or unreadable mid-write; retry
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) {
      try {
        if (fs.readFileSync(lockPath, "utf8").trim() === owner) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // already removed
      }
    }
  }
}

function resolveVerifyTargetPath(rawFile: string, cwd: string, explicitRoot?: string): string {
  return resolveCommandFilePath(rawFile, cwd, explicitRoot);
}

function mergeUniqueWarnings(target: string[], incoming: readonly string[]): void {
  for (const w of incoming) {
    if (!target.includes(w)) {
      target.push(w);
    }
  }
}

interface RemediationSharedState {
  daemonReady?: boolean;
  daemonUnavailable?: boolean;
  warmingExtractors: Set<string>;
  rustCrateContexts: Map<string, Promise<Awaited<ReturnType<typeof loadRustCrateContext>>>>;
}

async function remediatePerFileErrors(params: {
  target: string;
  languageId: string;
  projectRoot: string;
  csharpDaemonRoot?: string;
  workspaceRoot: string;
  perFile: Array<{ diagnostic: Diagnostic; mapped: CliDiagnostic }>;
  noWait: boolean;
  waitReadyMs: number;
  warnings: string[];
  shared?: RemediationSharedState;
}): Promise<CliRemediation[]> {
  const {
    target,
    languageId,
    projectRoot,
    csharpDaemonRoot,
    workspaceRoot,
    perFile,
    noWait,
    waitReadyMs,
    warnings,
    shared,
  } = params;
  const remediation: CliRemediation[] = [];
  if (perFile.length === 0) {
    return remediation;
  }

  const daemonProjectRoot = csharpDaemonRoot ?? canonicalRoot(projectRootForFile(target, languageId) ?? projectRoot);
  const requestTimeoutMs = noWait ? 15_000 : Math.max(60_000, waitReadyMs + 15_000);

  let rustLocalDefs: Set<string> | undefined;
  let rustCrateContext: Awaited<ReturnType<typeof loadRustCrateContext>> | undefined;
  if (languageId === "rust") {
    try {
      rustLocalDefs = localRustDefs(fs.readFileSync(target, "utf8"));
    } catch {
      rustLocalDefs = undefined;
    }
    const needsCrateContext = perFile.some(
      ({ diagnostic }) => diagnostic.code === "E0432" || diagnostic.code === "E0433",
    );
    if (needsCrateContext) {
      const crateKey = canonicalRoot(projectRoot);
      if (shared !== undefined) {
        let pending = shared.rustCrateContexts.get(crateKey);
        if (pending === undefined) {
          pending = loadRustCrateContext(projectRoot);
          shared.rustCrateContexts.set(crateKey, pending);
        }
        rustCrateContext = await pending;
      } else {
        rustCrateContext = await loadRustCrateContext(projectRoot);
      }
    }
  }

  const classifiedEntries = perFile.map(({ diagnostic }) => {
    const classified = classifyDiagnosticForLanguage(
      languageId,
      diagnostic,
      rustCrateContext?.resolution,
      rustLocalDefs,
    );
    const terminalPayload =
      classified.kind === "hallucination"
        ? terminalPayloadFor(languageId, classified.hallucination, rustCrateContext?.catalogPayload)
        : undefined;
    return { diagnostic, classified, terminalPayload };
  });

  const needsDaemon =
    DAEMON_LANGUAGES.has(languageId) &&
    classifiedEntries.some(({ classified, terminalPayload }) => {
      if (terminalPayload !== undefined) {
        return false;
      }
      if (classified.kind === "hallucination") {
        return (
          classified.hallucination.kind !== "unresolved-crate" &&
          classified.hallucination.kind !== "operand-mismatch"
        );
      }
      return true;
    });

  const extractorKey = `${languageId}\u0000${daemonProjectRoot}`;
  let daemonReady = shared?.daemonReady === true;
  let extractorWarming = shared?.warmingExtractors.has(extractorKey) === true;
  if (needsDaemon && !daemonReady && shared?.daemonUnavailable !== true) {
    try {
      await ensureDaemon(workspaceRoot);
      daemonReady = true;
      if (shared !== undefined) {
        shared.daemonReady = true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      mergeUniqueWarnings(warnings, [`daemon unavailable for remediation (${msg}); degraded to compiler diagnostics`]);
      if (shared !== undefined) {
        shared.daemonUnavailable = true;
      }
    }
  }

  for (const { diagnostic, classified, terminalPayload } of classifiedEntries) {
    const label = hallucinationLabel(classified);
    if (terminalPayload !== undefined) {
      remediation.push({
        file: target,
        hallucinationClass: label,
        payload: terminalPayload,
      });
      continue;
    }

    let payload: string | undefined;
    let qualifyEdit: { range: unknown; newText: string } | undefined;
    const primary = diagnostic.spans.find((s) => s.isPrimary) ?? diagnostic.spans[0];
    const wantsLsp =
      classified.kind === "unresolved-name" ||
      classified.kind === "unclassified" ||
      (classified.kind === "hallucination" &&
        classified.hallucination.kind !== "unresolved-crate" &&
        classified.hallucination.kind !== "operand-mismatch");

    if (daemonReady && !extractorWarming && wantsLsp) {
      const cursor =
        classified.kind === "hallucination"
          ? classified.hallucination.cursor
          : classified.kind === "unresolved-name"
            ? classified.cursor
            : primary !== undefined
              ? { line: primary.lineStart - 1, character: primary.columnStart - 1 }
              : undefined;
      const wantQualify =
        classified.kind === "unresolved-name" ||
        classified.kind === "unclassified" ||
        (languageId === "rust" &&
          classified.kind === "hallucination" &&
          classified.hallucination.kind === "unresolved-method");
      try {
        const raw = (await requestWithRetry(
          workspaceRoot,
          "remediate",
          {
            projectRoot: daemonProjectRoot,
            languageId,
            file: target,
            ...(cursor !== undefined ? { cursor } : {}),
            ...(classified.kind === "hallucination" ? { hallucination: classified.hallucination } : {}),
            wantQualify,
            noWait,
            waitReadyMs,
          },
          requestTimeoutMs,
        )) as (RemediateReply & { warming?: boolean }) | null;
        if (raw !== null && typeof raw === "object" && raw.warming === true) {
          extractorWarming = true;
          shared?.warmingExtractors.add(extractorKey);
          mergeUniqueWarnings(warnings, [
            `the ${languageId} extractor is still warming; remediation degraded to compiler diagnostics`,
          ]);
        } else if (raw !== null && typeof raw === "object") {
          if (typeof raw.payload === "string" && raw.payload.length > 0) {
            payload = raw.payload;
          }
          if (isValidQualifyEdit(raw.qualifyEdit)) {
            qualifyEdit = { range: raw.qualifyEdit.range, newText: raw.qualifyEdit.newText };
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        mergeUniqueWarnings(warnings, [`remediation query degraded (${msg})`]);
      }
    }

    remediation.push({
      file: target,
      hallucinationClass: label,
      payload: payload ?? diagnostic.rendered ?? diagnostic.message,
      ...(qualifyEdit !== undefined ? { qualifyEdit } : {}),
    });
  }

  return remediation;
}

interface CachedOracleOutcome {
  checked?: OracleCheckResult;
  reasons: string[];
  crashError?: unknown;
}

/** Normalize the cache key for whole-project compiler checks in multi-file
 *  `c80 verify <file...>` batches (`python` remains per-file since pyright
 *  checks the individual passed file; coverage-probed languages — TS/JS, Go,
 *  and C# — memoize `runCommand` so per-file `fileCovered` runs cleanly). */
export function verifyProjectCacheKey(languageId: string, projectRoot: string, targetFile: string): string {
  const family = TS_FAMILY.has(languageId) ? "typescript" : languageId;
  const canonProject = canonicalRoot(projectRoot);
  if (family === "python") {
    return `${family}\u0000${canonProject}\u0000${canonicalRoot(targetFile)}`;
  }
  return `${family}\u0000${canonProject}`;
}

/** Memoize `CsOracle.parseCheckOutput` per `(crateRoot, checkCommand)` for a
 *  single batch invocation. `CsOracle.parseCheckOutput` unlinks its out-of-band
 *  SARIF file on first read; when `memoizedRunCommand` reuses the `dotnet build`
 *  result for subsequent files in the same project, returning the cached
 *  diagnostics prevents a false `crashed` verdict on the second file. */
function wrapCSharpOracleForBatch(oracle: CompilerOracle): CompilerOracle {
  const parsedByKey = new Map<string, Diagnostic[]>();
  const lastCommandKeyByRoot = new Map<string, string>();
  const origBuildCheck = oracle.buildCheckCommand.bind(oracle);
  const origParse = oracle.parseCheckOutput.bind(oracle);
  const wrapped = Object.create(oracle) as CompilerOracle;
  wrapped.buildCheckCommand = (crateRoot: string, project?: string, filePath?: string): CheckCommand => {
    const cmd = origBuildCheck(crateRoot, project, filePath);
    lastCommandKeyByRoot.set(canonicalRoot(crateRoot), JSON.stringify([cmd.command, cmd.args, cmd.cwd]));
    return cmd;
  };
  wrapped.parseCheckOutput = (stdout: string, crateRoot?: string, checkStartMs?: number): Diagnostic[] => {
    if (crateRoot === undefined) {
      return origParse(stdout, crateRoot, checkStartMs);
    }
    const canon = canonicalRoot(crateRoot);
    const cmdKey = lastCommandKeyByRoot.get(canon) ?? "";
    const cacheKey = `${canon}\u0000${cmdKey}`;
    const cached = parsedByKey.get(cacheKey);
    if (cached !== undefined) {
      return [...cached];
    }
    const parsed = origParse(stdout, crateRoot, checkStartMs);
    parsedByKey.set(cacheKey, parsed);
    return [...parsed];
  };
  return wrapped;
}

function createMemoizedRunCommand(baseRunCommand: RunCommandFn): RunCommandFn {
  const cache = new Map<string, Promise<RunCommandResult>>();
  return (cmd: CheckCommand, signal?: AbortSignal): Promise<RunCommandResult> => {
    const key = JSON.stringify([cmd.command, cmd.args, cmd.cwd, cmd.diagnosticsOnStderr === true]);
    const existing = cache.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const pending = baseRunCommand(cmd, signal);
    cache.set(key, pending);
    return pending;
  };
}

function spawnCheckCommand(cmd: CheckCommand, signal?: AbortSignal): Promise<RunCommandResult> {
  return new Promise((resolve, reject) => {
    const offline =
      cmd.command === "cargo" ? { CARGO_NET_OFFLINE: process.env.CARGO_NET_OFFLINE ?? "true" } : {};
    const child = spawn(cmd.command, cmd.args, {
      cwd: cmd.cwd,
      env: { ...process.env, ...offline, ...(cmd.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      signal,
      windowsHide: true,
    });
    let out = "";
    let err = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      out += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      err += chunk;
    });
    child.on("error", reject);
    child.on("close", (code: number | null) => {
      resolve({
        exitCode: code ?? -1,
        stdout: out,
        stderr: err,
      });
    });
  });
}

async function runVerifyBatch(
  rawFiles: readonly string[],
  opts: VerifyOptions,
  started: number,
  coldStartMs: number,
  explicitRoot: string | undefined,
): Promise<CommandOutcome> {
  const resolvedTargets = rawFiles.map((rawFile) => resolveVerifyTargetPath(rawFile, opts.workspaceRoot, explicitRoot));
  let firstExisting: string | undefined;
  for (const target of resolvedTargets) {
    if (fs.existsSync(target)) {
      firstExisting = target;
      break;
    }
  }
  const workspaceRoot = explicitRoot ?? repoRootFor(firstExisting ?? opts.workspaceRoot, opts.workspaceRoot);
  const warnings: string[] = [];
  const memoizedRunCommand = createMemoizedRunCommand(opts.runCommand ?? spawnCheckCommand);
  const projectCheckCache = new Map<string, Promise<CachedOracleOutcome>>();
  const oracleCache = new Map<string, CompilerOracle>();
  const remediationShared: RemediationSharedState = { warmingExtractors: new Set(), rustCrateContexts: new Map() };

  const batchItems: BatchVerifyItem[] = [];
  const textSections: string[] = [];
  const resolvedLangs = new Set<string>();

  for (let i = 0; i < rawFiles.length; i++) {
    const rawFile = rawFiles[i];
    const target = resolvedTargets[i];

    if (!fs.existsSync(target)) {
      const message = `file not found: ${rawFile}`;
      batchItems.push({
        file: rawFile,
        ok: false,
        status: "error",
        error: { code: "not-found", message },
      });
      textSections.push(`${rawFile}: not-found: ${message}`);
      continue;
    }

    const languageId = languageForFile(target);
    if (languageId === undefined) {
      const message = `no compiler oracle handles ${path.extname(target) || "this file type"}`;
      batchItems.push({
        file: rawFile,
        ok: false,
        status: "error",
        error: { code: "unsupported-language", message },
      });
      textSections.push(`${rawFile}: unsupported-language: ${message}`);
      continue;
    }

    const oracleFamily = TS_FAMILY.has(languageId) ? "typescript" : languageId;
    const oracleKey = oracleFamily === "python" ? `${oracleFamily}\u0000${path.dirname(target)}` : oracleFamily;
    let oracle = oracleCache.get(oracleKey);
    if (oracle === undefined) {
      const created = oracleForCli(languageId, workspaceRoot, path.dirname(target));
      if (created !== undefined) {
        oracle = languageId === "csharp" ? wrapCSharpOracleForBatch(created) : created;
        oracleCache.set(oracleKey, oracle);
      }
    }
    if (oracle === undefined) {
      const message = `no compiler oracle registered for ${languageId}`;
      batchItems.push({
        file: rawFile,
        ok: false,
        status: "error",
        error: { code: "unsupported-language", message },
      });
      textSections.push(`${rawFile}: unsupported-language: ${message}`);
      continue;
    }

    resolvedLangs.add(languageId);
    const projectRoot = oracle.detectCrateRoot(target);
    const csharpDaemonRoot =
      languageId === "csharp" && projectRoot !== undefined
        ? canonicalRoot(projectRootForFile(target, languageId) ?? projectRoot)
        : undefined;
    if (csharpDaemonRoot !== undefined) {
      mergeUniqueWarnings(warnings, csharpWarningsFor("csharp", csharpDaemonRoot, target));
    }

    if (projectRoot === undefined) {
      if (TS_FAMILY.has(languageId) && nearestAncestorFile(target, "tsconfig.json") !== undefined) {
        const message = `a tsconfig.json is present but no project-local node_modules/typescript resolves for ${target}`;
        batchItems.push({
          file: target,
          ok: false,
          status: "error",
          error: { code: "toolchain-missing", message },
        });
        textSections.push(`${rawFile}: toolchain-missing: ${message}`);
        continue;
      }
      const reason = oracle.describeMissingRoot?.(target) ?? `no ${languageId} project manifest above ${target}`;
      const result: VerifyResult = { verdict: "inapplicable", file: target, languageId, reason, diagnostics: [] };
      batchItems.push({
        file: target,
        ok: false,
        status: "error",
        result,
        error: { code: "not-found", message: reason },
      });
      textSections.push(textFor(result));
      continue;
    }

    const execCheck = async (): Promise<CachedOracleOutcome> => {
      const reasons: string[] = [];
      try {
        const runCheck = () =>
          runOracleCheck(oracle!, target, {
            runCommand: memoizedRunCommand,
            log: process.env.C80_DEBUG === "1" ? (line) => process.stderr.write(`${line}\n`) : undefined,
            envReason: (reason) => reasons.push(reason),
          });
        const checked = languageId === "csharp" ? await withCSharpVerifyLock(projectRoot, runCheck) : await runCheck();
        return { checked, reasons };
      } catch (err) {
        return { reasons, crashError: err };
      }
    };

    let outcome: CachedOracleOutcome;
    if (oracle.buildCoverageCommand !== undefined && oracle.fileCovered !== undefined) {
      // Coverage-probed languages (TS/JS, Go, C#) run through `memoizedRunCommand`,
      // deduplicating both the coverage probe and the whole-project compiler
      // invocation while evaluating `fileCovered` per target file.
      outcome = await execCheck();
    } else {
      const cacheKey = verifyProjectCacheKey(languageId, projectRoot, target);
      let pending = projectCheckCache.get(cacheKey);
      if (pending === undefined) {
        pending = execCheck();
        projectCheckCache.set(cacheKey, pending);
      }
      outcome = await pending;
    }

    if (outcome.crashError !== undefined) {
      const message = outcome.crashError instanceof Error ? outcome.crashError.message : String(outcome.crashError);
      const missingToolchain = /ENOENT|could not start|not found/i.test(message);
      const result: VerifyResult = {
        verdict: "crashed",
        file: target,
        languageId,
        projectRoot,
        reason: message,
        diagnostics: [],
      };
      batchItems.push({
        file: target,
        ok: false,
        status: "error",
        result,
        error: { code: missingToolchain ? "toolchain-missing" : "internal", message },
      });
      textSections.push(textFor(result));
      continue;
    }

    const checked = outcome.checked;
    if (checked === undefined) {
      const reason = outcome.reasons[0] ?? `the ${languageId} project check does not load ${target}`;
      const result: VerifyResult = {
        verdict: "inapplicable",
        file: target,
        languageId,
        projectRoot,
        reason,
        diagnostics: [],
      };
      batchItems.push({
        file: target,
        ok: false,
        status: "error",
        result,
        error: { code: "not-found", message: reason },
      });
      textSections.push(textFor(result));
      continue;
    }

    const targetReal = realPath(target);
    const allMapped = checked.diagnostics.map((d, index) => ({
      diagnostic: d,
      mapped: mapDiagnostic(d, oracle, checked.crateRoot, targetReal),
      index,
    }));
    const allErrors = allMapped.filter(({ mapped }) => mapped.severity === "error");
    if (!checked.success && allErrors.length === 0) {
      const reason = outcome.reasons[0] ?? "the check failed with no parseable diagnostic";
      const missingToolchain = /not installed|could not start|ENOENT|not found on PATH/i.test(reason);
      const result: VerifyResult = {
        verdict: "crashed",
        file: target,
        languageId,
        projectRoot,
        reason,
        diagnostics: allMapped.map((entry) => entry.mapped),
      };
      batchItems.push({
        file: target,
        ok: false,
        status: "error",
        result,
        error: { code: missingToolchain ? "toolchain-missing" : "internal", message: reason },
      });
      textSections.push(textFor(result));
      continue;
    }

    // Attribute diagnostics strictly per target file in multi-file batch mode
    // (preserving unlocated project-global diagnostics when the build failed).
    const fileEntries = allMapped.filter(
      ({ mapped }) => mapped.inTargetFile || (mapped.line === 0 && mapped.column === 0),
    );
    const fileDiagnostics = fileEntries.map(({ mapped }) => mapped);
    const fileErrors = fileEntries.filter(({ mapped }) => mapped.severity === "error");
    const verdict = fileErrors.length > 0 ? "errors" : "clean";

    const remediation =
      opts.remediate && fileErrors.length > 0
        ? await remediatePerFileErrors({
            target,
            languageId,
            projectRoot,
            csharpDaemonRoot,
            workspaceRoot,
            perFile: fileErrors.filter(({ mapped }) => mapped.inTargetFile),
            noWait: opts.noWait === true,
            waitReadyMs: opts.waitReadyMs ?? 45_000,
            warnings,
            shared: remediationShared,
          })
        : [];

    const result: VerifyResult = {
      verdict,
      file: target,
      languageId,
      projectRoot,
      diagnostics: fileDiagnostics,
      ...(remediation.length > 0 ? { remediation } : {}),
    };
    batchItems.push({
      file: target,
      ok: true,
      status: "ok",
      result,
    });
    textSections.push(textFor(result));
  }

  const batchResult: BatchVerifyResult = {
    batch: true,
    results: batchItems,
  };
  const joinedText = textSections.join("\n---\n");
  const meta = {
    workspaceRoot,
    ...(resolvedLangs.size === 1 ? { languageId: [...resolvedLangs][0] } : {}),
    coldStartMs,
    queryMs: Date.now() - started,
    warnings,
  };

  // Fail-closed exit precedence: refusal/crash/inapplicable (2) > diagnostics (1) > clean (0).
  const firstRefusal = batchItems.find(
    (item) =>
      item.status === "error" ||
      !item.ok ||
      item.result?.verdict === "crashed" ||
      item.result?.verdict === "inapplicable",
  );
  if (firstRefusal !== undefined) {
    const errCode: CliErrorCode = firstRefusal.error?.code ?? "internal";
    const errMessage =
      firstRefusal.error?.message ?? firstRefusal.result?.reason ?? `verify refused for ${firstRefusal.file}`;
    return {
      exitCode: EXIT_REFUSAL,
      text: joinedText,
      envelope: {
        ok: false,
        command: "verify",
        result: batchResult,
        error: {
          code: errCode,
          message: errMessage,
          details: batchResult,
        },
        meta,
      },
    };
  }

  const anyDiagnostics = batchItems.some((item) => item.result?.verdict === "errors");
  return {
    exitCode: anyDiagnostics ? EXIT_DIAGNOSTICS : EXIT_OK,
    text: joinedText,
    envelope: {
      ok: true,
      command: "verify",
      result: batchResult,
      meta,
    },
  };
}

export async function runVerify(opts: VerifyOptions): Promise<CommandOutcome> {
  const started = Date.now();
  // Process spawn + module load + argument parsing: the part of latency the
  // CLI itself owns. Everything after is the toolchain's.
  const coldStartMs = opts.processStartMs !== undefined ? Math.max(0, started - opts.processStartMs) : 0;
  let explicitRoot: string | undefined;
  if (opts.root !== undefined) {
    const rootCheck = validateExplicitRoot(opts.root);
    if (!rootCheck.ok) {
      return {
        exitCode: EXIT_REFUSAL,
        text: `not-found: ${rootCheck.message}`,
        envelope: {
          ok: false,
          command: "verify",
          error: { code: "not-found", message: rootCheck.message },
          meta: {
            workspaceRoot: canonicalRoot(opts.root),
            coldStartMs,
            queryMs: Date.now() - started,
            warnings: [],
          },
        },
      };
    }
    explicitRoot = rootCheck.canonical;
  }

  const rawFiles = opts.files !== undefined && opts.files.length > 0 ? opts.files : [opts.file];
  if (rawFiles.length >= 2) {
    return await runVerifyBatch(rawFiles, opts, started, coldStartMs, explicitRoot);
  }
  const singleFile = rawFiles[0];
  const target = resolveVerifyTargetPath(singleFile, opts.workspaceRoot, explicitRoot);
  const workspaceRoot = explicitRoot ?? repoRootFor(target, opts.workspaceRoot);
  const baseMeta = {
    workspaceRoot,
    coldStartMs,
    queryMs: 0,
    warnings: [] as string[],
  };

  if (!fs.existsSync(target)) {
    return {
      exitCode: EXIT_REFUSAL,
      text: `not-found: ${singleFile}`,
      envelope: {
        ok: false,
        command: "verify",
        error: { code: "not-found", message: `file not found: ${singleFile}` },
        meta: { ...baseMeta, queryMs: Date.now() - started },
      },
    };
  }

  const languageId = languageForFile(target);
  if (languageId === undefined) {
    return {
      exitCode: EXIT_REFUSAL,
      text: `unsupported-language: ${target}`,
      envelope: {
        ok: false,
        command: "verify",
        error: {
          code: "unsupported-language",
          message: `no compiler oracle handles ${path.extname(target) || "this file type"}`,
        },
        meta: { ...baseMeta, queryMs: Date.now() - started },
      },
    };
  }

  const oracle = oracleForCli(languageId, workspaceRoot, path.dirname(target));
  if (oracle === undefined) {
    return {
      exitCode: EXIT_REFUSAL,
      text: `unsupported-language: ${languageId}`,
      envelope: {
        ok: false,
        command: "verify",
        error: { code: "unsupported-language", message: `no compiler oracle registered for ${languageId}` },
        meta: { ...baseMeta, languageId, queryMs: Date.now() - started },
      },
    };
  }

  const projectRoot = oracle.detectCrateRoot(target);
  const csharpDaemonRoot =
    languageId === "csharp" && projectRoot !== undefined
      ? canonicalRoot(projectRootForFile(target, languageId) ?? projectRoot)
      : undefined;
  const meta = {
    ...baseMeta,
    languageId,
    ...(projectRoot !== undefined ? { projectRoot } : {}),
    // Synchronous filesystem-only check so `verify` preserves its zero-LSP
    // invariant when `--remediate` is off while surfacing unrestored NuGet
    // warnings across `clean`, `errors`, `inapplicable`, `crashed`, and
    // `--remediate`.
    warnings:
      csharpDaemonRoot !== undefined ? csharpWarningsFor("csharp", csharpDaemonRoot, target) : ([] as string[]),
  };

  if (projectRoot === undefined) {
    // A tsconfig with no project-local typescript is a MISSING TOOLCHAIN, not
    // an inapplicable language: the project is there, the checker is not. The
    // contract gives that exit 2. Every other oracle reaches this state only
    // when it genuinely has no project (its missing binary fails at spawn).
    if (TS_FAMILY.has(languageId) && nearestAncestorFile(target, "tsconfig.json") !== undefined) {
      const message = `a tsconfig.json is present but no project-local node_modules/typescript resolves for ${target}`;
      return {
        exitCode: EXIT_REFUSAL,
        text: `toolchain-missing: ${message}`,
        envelope: {
          ok: false,
          command: "verify",
          error: { code: "toolchain-missing", message },
          meta: { ...meta, queryMs: Date.now() - started },
        },
      };
    }
    const reason = oracle.describeMissingRoot?.(target) ?? `no ${languageId} project manifest above ${target}`;
    const result: VerifyResult = { verdict: "inapplicable", file: target, languageId, reason, diagnostics: [] };
    return {
      exitCode: EXIT_OK,
      text: textFor(result),
      envelope: { ok: true, command: "verify", result, meta: { ...meta, queryMs: Date.now() - started } },
    };
  }

  const reasons: string[] = [];
  let checked;
  try {
    const runCheck = () =>
      runOracleCheck(oracle, target, {
        ...(opts.runCommand !== undefined ? { runCommand: opts.runCommand } : {}),
        log: process.env.C80_DEBUG === "1" ? (line) => process.stderr.write(`${line}\n`) : undefined,
        envReason: (reason) => reasons.push(reason),
      });
    checked = languageId === "csharp" ? await withCSharpVerifyLock(projectRoot, runCheck) : await runCheck();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const missingToolchain = /ENOENT|could not start|not found/i.test(message);
    const result: VerifyResult = {
      verdict: "crashed",
      file: target,
      languageId,
      projectRoot,
      reason: message,
      diagnostics: [],
    };
    return {
      exitCode: EXIT_REFUSAL,
      text: textFor(result),
      envelope: {
        ok: false,
        command: "verify",
        result,
        error: {
          code: missingToolchain ? "toolchain-missing" : "internal",
          message,
        },
        meta: { ...meta, queryMs: Date.now() - started },
      },
    };
  }

  if (checked === undefined) {
    const reason = reasons[0] ?? `the ${languageId} project check does not load ${target}`;
    const result: VerifyResult = { verdict: "inapplicable", file: target, languageId, projectRoot, reason, diagnostics: [] };
    return {
      exitCode: EXIT_OK,
      text: textFor(result),
      envelope: { ok: true, command: "verify", result, meta: { ...meta, queryMs: Date.now() - started } },
    };
  }

  const diagnostics = checked.diagnostics.map((d) => mapDiagnostic(d, oracle, checked.crateRoot, target));
  const errorDiagnostics = diagnostics.filter((d) => d.severity === "error");
  if (!checked.success && errorDiagnostics.length === 0) {
    const reason = reasons[0] ?? "the check failed with no parseable diagnostic";
    // The check did RUN here (a spawn failure was caught above), so silence is
    // a toolchain/environment problem, not a missing binary, unless the
    // strategy itself described it that way.
    const missingToolchain = /not installed|could not start|ENOENT|not found on PATH/i.test(reason);
    const result: VerifyResult = {
      verdict: "crashed",
      file: target,
      languageId,
      projectRoot,
      reason,
      diagnostics,
    };
    return {
      exitCode: EXIT_REFUSAL,
      text: textFor(result),
      envelope: {
        ok: false,
        command: "verify",
        result,
        error: { code: missingToolchain ? "toolchain-missing" : "internal", message: reason },
        meta: { ...meta, queryMs: Date.now() - started },
      },
    };
  }

  // Diagnostics win over the toolchain's exit verdict: an error-severity
  // diagnostic is never reported as clean, even from a toolchain that
  // (wrongly) exits 0.
  const verdict = errorDiagnostics.length > 0 ? "errors" : checked.success ? "clean" : "errors";

  // `--remediate` is PER FILE. Only diagnostics whose primary span resolves
  // INTO the target file may be fed its cursor; another file's line/column is
  // never used as a position inside this file.
  const remediation: CliRemediation[] =
    opts.remediate && errorDiagnostics.length > 0
      ? await remediatePerFileErrors({
          target,
          languageId,
          projectRoot,
          csharpDaemonRoot,
          workspaceRoot,
          perFile: checked.diagnostics
            .map((diagnostic, index) => ({ diagnostic, mapped: diagnostics[index] }))
            .filter(({ mapped }) => mapped.inTargetFile && mapped.severity === "error"),
          noWait: opts.noWait === true,
          waitReadyMs: opts.waitReadyMs ?? 45_000,
          warnings: meta.warnings,
        })
      : [];

  const result: VerifyResult = {
    verdict,
    file: target,
    languageId,
    projectRoot,
    diagnostics,
    ...(remediation.length > 0 ? { remediation } : {}),
  };
  return {
    exitCode: verdict === "clean" ? EXIT_OK : EXIT_DIAGNOSTICS,
    text: textFor(result),
    envelope: { ok: true, command: "verify", result, meta: { ...meta, queryMs: Date.now() - started } },
  };
}
