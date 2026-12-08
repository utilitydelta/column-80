/**
 * `c80 verify <file>` — the zero-LSP leg of the CLI. Runs the language's
 * `CompilerOracle` and maps its diagnostics into the frozen wire envelope.
 *
 * Zero-LSP is the invariant: this command never starts a language server and
 * never touches `c80d`. `--remediate` (phase 3) layers the LSP surface on top
 * of exactly this oracle result.
 */
import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import {
  Diagnostic,
  GoOracle,
  RustOracle,
  TsOracle,
  runOracleCheck,
} from "../../core/compilerOracle";
import { CsOracle } from "../../core/csOracle";
import { PyOracle } from "../../core/pyOracle";
import type { CompilerOracle } from "../../core/compilerOracle";
import { classifyHallucination } from "../../core/compilerDirected";
import { ensureDaemon, requestOnce } from "../daemonClient";
import { languageForFile } from "../language";
import {
  CliDiagnostic,
  CliEnvelope,
  CliRemediation,
  EXIT_DIAGNOSTICS,
  EXIT_OK,
  EXIT_REFUSAL,
  VerifyResult,
} from "../protocol";

export interface VerifyOptions {
  file: string;
  /** Repository/workspace root the CLI resolved; used for bare Python roots. */
  workspaceRoot: string;
  remediate: boolean;
  json: boolean;
  /** Epoch ms at process start, for the cold-start measurement. */
  processStartMs?: number;
}

export interface CommandOutcome {
  exitCode: number;
  envelope: CliEnvelope<VerifyResult>;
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

function textFor(result: VerifyResult): string {
  if (result.verdict === "clean") {
    return `clean: ${result.file} (${result.languageId})`;
  }
  if (result.verdict === "inapplicable") {
    return `inapplicable: ${result.reason ?? result.file}`;
  }
  if (result.verdict === "crashed") {
    return `crashed: ${result.reason ?? result.file}`;
  }
  const lines = result.diagnostics.map(
    (d) =>
      `${d.file}:${d.line}:${d.column} ${d.severity}${d.code !== undefined ? ` ${d.code}` : ""} ${d.message}`,
  );
  return lines.length > 0 ? lines.join("\n") : `errors: ${result.file}`;
}

export async function runVerify(opts: VerifyOptions): Promise<CommandOutcome> {
  const started = Date.now();
  const workspaceRoot = realPath(opts.workspaceRoot);
  const target = realPath(opts.file);
  // Process spawn + module load + argument parsing: the part of latency the
  // CLI itself owns. Everything after is the toolchain's.
  const coldStartMs = opts.processStartMs !== undefined ? Math.max(0, started - opts.processStartMs) : 0;
  const baseMeta = {
    workspaceRoot,
    coldStartMs,
    queryMs: 0,
    warnings: [] as string[],
  };

  if (!fs.existsSync(target)) {
    return {
      exitCode: EXIT_REFUSAL,
      text: `not-found: ${opts.file}`,
      envelope: {
        ok: false,
        command: "verify",
        error: { code: "not-found", message: `file not found: ${opts.file}` },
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
  const meta = {
    ...baseMeta,
    languageId,
    ...(projectRoot !== undefined ? { projectRoot } : {}),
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
    checked = await runOracleCheck(oracle, target, {
      log: (line) => process.stderr.write(`${line}\n`),
      envReason: (reason) => reasons.push(reason),
    });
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
  const remediation: CliRemediation[] = [];
  if (opts.remediate && errorDiagnostics.length > 0) {
    const perFile = checked.diagnostics
      .map((diagnostic, index) => ({ diagnostic, mapped: diagnostics[index] }))
      .filter(({ mapped }) => mapped.inTargetFile && mapped.severity === "error");
    if (perFile.length > 0) {
      let daemonReady = false;
      try {
        await ensureDaemon(workspaceRoot);
        daemonReady = true;
      } catch {
        // The compiler's own rendered text is still a truthful payload.
      }
      for (const { diagnostic } of perFile) {
        const primary = diagnostic.spans.find((s) => s.isPrimary) ?? diagnostic.spans[0];
        let qualifyEdit: { range: unknown; newText: string } | undefined;
        if (daemonReady && primary !== undefined) {
          try {
            const edit = (await requestOnce(
              workspaceRoot,
              "qualify",
              {
                projectRoot,
                languageId,
                file: target,
                line: primary.lineStart - 1,
                character: primary.columnStart - 1,
              },
              20_000,
            )) as { range: unknown; newText: string } | null;
            if (edit !== null) {
              qualifyEdit = { range: edit.range, newText: edit.newText };
            }
          } catch {
            // Optional: a server that cannot qualify degrades the entry.
          }
        }
        const classified = classifyHallucination(diagnostic);
        remediation.push({
          file: target,
          hallucinationClass: classified?.kind ?? "unclassified",
          payload: diagnostic.rendered ?? diagnostic.message,
          ...(qualifyEdit !== undefined ? { qualifyEdit } : {}),
        });
      }
    }
  }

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
