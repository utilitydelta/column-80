/**
 * `c80` — the thin CLI client. Dispatches `verify`, `shape`, `callers`,
 * `outline`, `body`, `pack`, `skill`, `stats`, `warm`, `status`, and `stop`,
 * spawning `c80d` on demand for LSP-backed commands. Keep this file a
 * dispatcher: parsing and printing live here, real work lives in
 * `src/cli/commands/*`.
 */
import * as fs from "fs";
import * as path from "path";
import { runFind } from "./commands/find";
import { runVerify } from "./commands/verify";
import { runStatus, runStop, runWarm } from "./commands/daemon";
import { runShape } from "./commands/shape";
import { runCallers } from "./commands/callers";
import { runRefs } from "./commands/refs";
import { runOutline } from "./commands/outline";
import { runBody } from "./commands/body";
import { runPack } from "./commands/pack";
import { runSkill, type SkillInstallTarget } from "./commands/skill";
import { runMcpServer } from "./commands/mcp";
import { runAntigravity, type AntigravityAction } from "./commands/antigravity";
import { runStats, tryRecordStat } from "./commands/stats";
import { classifyTargetInput } from "./addressing";
import { DEFAULT_FIND_BUDGET, DEFAULT_FIND_MAX_RESULTS, parseFindKindFilter } from "./findCore";
import { DEFAULT_CALLERS_BUDGET, DEFAULT_MAX_CALLERS, isInsideWorkspace } from "./callersCore";
import { DEFAULT_REFS_BUDGET, DEFAULT_REFS_CONTEXT, DEFAULT_REFS_MAX } from "./refsCore";
import { DEFAULT_SHAPE_BUDGET, type ShapeResult } from "./shapeCore";
import {
  DEFAULT_OUTLINE_BUDGET,
  DEFAULT_OUTLINE_DEPTH,
  compileOutlineMatchPattern,
  parseOutlineKindFilter,
} from "./outlineCore";
import { DEFAULT_BODY_BUDGET, DEFAULT_BODY_MAX_LINES } from "./bodyCore";
import {
  DEFAULT_PACK_BUDGET,
  DEFAULT_PACK_MAX_CALLERS,
  DEFAULT_PACK_MAX_LINES,
  DEFAULT_PACK_MAX_TYPES,
} from "./packCore";
import { canonicalRoot, repoRootFor, resolveCommandFilePath } from "./paths";
import { parseLanguageFlag, VALID_LANGUAGE_FLAG_LIST } from "./language";
import {
  normalizeActorFilter,
  parseSinceArg,
  RECORDED_COMMANDS,
  resolveActorId,
  sanitizeTarget,
  SHELL_CAP_BYTES,
  type StatEventInput,
} from "./statsCore";
import { C80_VERSION } from "./version";
import { MAX_CONTEXT_LINES, MIN_CONTEXT_LINES } from "./verbatimWindows";
import {
  CliCommand,
  CliEnvelope,
  EXIT_OK,
  EXIT_REFUSAL,
  type BatchBodyResult,
  type BatchCallersResult,
  type BatchFindResult,
  type BatchOutlineResult,
  type BatchRefsResult,
  type BatchShapeResult,
  type BodyResult,
  type CallersResult,
  type FindResult,
  type OutlineResult,
  type PackResult,
  type RefsResult,
  type WarmEntry,
} from "./protocol";

/** Epoch ms the process started (`performance.timeOrigin` is the Node process
 *  origin, before any bundle code ran), so `meta.coldStartMs` measures process
 *  spawn + bundle load + parse. */
const PROCESS_START_MS = performance.timeOrigin;

function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const USAGE = `c80 <command> [options]

Commands:
  find <query...> [--lang <id>] [--kind <kinds>] [--file <path|substr>] [--max-results <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]
  verify <file...> [--remediate] [--root <dir>] [--actor <id>] [--json] [--wait-ready <ms>] [--no-wait]
  shape <TypeName|file::Type...> [--file <path|dir>|--lang <id>] [--no-doc] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]
  callers <target...> [--lang <id>] [--no-tests] [--usages] [--context <n>] [--reach] [--max-callers <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]
  refs <target...> [--lang <id>] [--no-tests] [--no-def] [--context <n>] [--max-refs <n>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]
  outline <file|dir...> [--exported|--all] [--no-doc|--comments] [--depth <n>] [--match <regex>] [--kind <kinds>] [--budget <tokens>] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]
  body <target...> [--lang <id>] [--no-doc] [--max-lines <n>] [--context <n>] [--budget <tokens>] [--raw] [--with-imports] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]
  pack <target> [--budget <tokens>] [--max-types <n>] [--max-lines <n>] [--max-callers <n>] [--context <n>] [--with-imports] [--no-shapes] [--no-reach] [--no-callers] [--no-tests] [--usages] [--root <dir>] [--actor <id>] [--wait-ready <ms>] [--no-wait] [--json]
  skill [--pointer] [--install [--target auto|all|claude|agents] [--dir <path>]] [--json]
  antigravity <install|uninstall> [--dir <path>] [--json]
  mcp
  stats [--root <dir>] [--actor <id>] [--since <iso|duration>] [--recent <n>] [--reset] [--json]
  warm [--root <dir>] [--lang <id>] [--actor <id>] [--json]
  status [--root <dir>] [--json]
  stop [--root <dir>] [--json]

Notes:
  --lang <id>        rust (rs), typescript (ts), javascript (js), go, python (py), csharp (cs)
  --actor <id>       Explicit actor label on recorded commands (overrides C80_AGENT_ID and session env vars; on stats, filters by actor)
  --budget <tokens>  Shell-safe default 2200 on shape/body, 2000 on find/callers/refs/outline/pack (0 = explicit unlimited escape hatch; narrow truncated queries with --max-lines, --match, --kind, --no-tests, or smaller batches)
  shape              Accepts bare TypeName or inline <file>::<Type> targets and --file <path|dir> directory scoping
  outline            --comments is for indexing tools: needs --json, adds docText, bodyComments and isTest, never truncates or caps files.
                     --comments covers only the symbols outline returns. For a complete index pass --all --depth 6.
                     At the directory default of depth 1, methods are left out.
  pack               --no-tests with --no-callers is ignored with a warning in meta.warnings

Options:
  -h, --help     Show usage and exit
  -v, --version  Show version and exit`;

function failure(command: CliCommand, message: string): CliEnvelope<never> {
  return {
    ok: false,
    command,
    error: { code: "usage", message },
    meta: { workspaceRoot: realPath(process.cwd()), queryMs: 0, warnings: [] },
  };
}

function relativizePath(rawPath: string, workspaceRoot: string, explicitRoot?: string): string {
  const root = canonicalRoot(workspaceRoot);
  const candidate = resolveCommandFilePath(rawPath, process.cwd(), explicitRoot);
  const abs = canonicalRoot(candidate);
  if (isInsideWorkspace(abs, root)) {
    const rel = path.relative(root, abs);
    return rel.length === 0 ? "." : rel.split(path.sep).join("/");
  }
  const parentAbs = canonicalRoot(path.dirname(candidate));
  if (isInsideWorkspace(parentAbs, root)) {
    const rel = path.relative(root, path.join(parentAbs, path.basename(candidate)));
    return rel.length === 0 ? "." : rel.split(path.sep).join("/");
  }
  return rawPath;
}

function relativizeTargetSpec(rawTarget: string, workspaceRoot: string, explicitRoot?: string): string {
  const classified = classifyTargetInput(rawTarget, (filePart) => {
    const resolved = resolveCommandFilePath(filePart, process.cwd(), explicitRoot);
    try {
      return fs.statSync(resolved).isFile();
    } catch {
      return false;
    }
  });
  if (classified.kind === "bare-symbol") {
    return rawTarget;
  }
  const dcolon = rawTarget.indexOf("::");
  if (dcolon > 0) {
    return `${relativizePath(rawTarget.slice(0, dcolon), workspaceRoot, explicitRoot)}${rawTarget.slice(dcolon)}`;
  }
  const lineMatch = /^(.*):(\d+)$/.exec(rawTarget);
  if (lineMatch !== null && lineMatch[1].length > 0) {
    return `${relativizePath(lineMatch[1], workspaceRoot, explicitRoot)}:${lineMatch[2]}`;
  }
  return relativizePath(rawTarget, workspaceRoot, explicitRoot);
}

function extractBatchLanguage(items: ReadonlyArray<{ ok: boolean; result?: { languageId?: string } }>): string | undefined {
  let lang: string | undefined;
  for (const item of items) {
    const cur = item.ok ? item.result?.languageId : undefined;
    if (typeof cur !== "string" || cur.length === 0) {
      continue;
    }
    if (lang === undefined) {
      lang = cur;
    } else if (lang !== cur) {
      return undefined;
    }
  }
  return lang;
}

function extractWarmLanguage(
  result: { warming?: WarmEntry[] } | undefined,
  explicitLang: string | undefined,
): string | undefined {
  const entries = result?.warming;
  if (Array.isArray(entries) && entries.length > 0) {
    let lang: string | undefined;
    for (const entry of entries) {
      if (lang === undefined) {
        lang = entry.languageId;
      } else if (lang !== entry.languageId) {
        return explicitLang;
      }
    }
    if (lang !== undefined) {
      return lang;
    }
  }
  return explicitLang;
}

async function emitRecordedOutcome(
  command: CliCommand,
  outcome: { exitCode: number; envelope: CliEnvelope<unknown>; text: string },
  json: boolean,
  info: {
    target?: string;
    batchCount: number;
    languageId?: string;
    truncated: boolean;
    actor?: string;
  },
): Promise<void> {
  const emitted = json ? `${JSON.stringify(outcome.envelope)}\n` : `${outcome.text}\n`;
  process.stdout.write(emitted);
  process.exitCode = outcome.exitCode;
  if (!RECORDED_COMMANDS.has(command)) {
    return;
  }
  const outBytes = Buffer.byteLength(emitted, "utf8");
  const languageId = outcome.envelope.meta.languageId ?? info.languageId;
  const target = sanitizeTarget(info.target);
  const errorCode = outcome.envelope.error?.code;
  const event: StatEventInput = {
    ts: Date.now(),
    actor: resolveActorId(process.env, info.actor),
    command,
    ...(languageId !== undefined && languageId.length > 0 ? { languageId } : {}),
    ...(target !== undefined ? { target } : {}),
    ok: outcome.envelope.ok,
    exitCode: outcome.exitCode,
    ...(errorCode !== undefined ? { errorCode } : {}),
    queryMs: outcome.envelope.meta.queryMs,
    outBytes,
    batchCount: info.batchCount,
    truncated: info.truncated,
    shellCapExceeded: outBytes > SHELL_CAP_BYTES,
  };
  await tryRecordStat(outcome.envelope.meta.workspaceRoot, event);
}

const COMMANDS_WITH_ROOT: ReadonlySet<CliCommand> = new Set([
  "find",
  "verify",
  "shape",
  "warm",
  "callers",
  "refs",
  "outline",
  "body",
  "pack",
]);

const COMMANDS_WITH_TARGET_SPEC: ReadonlySet<CliCommand> = new Set([
  "body",
  "callers",
  "refs",
  "pack",
]);

const VALUE_FLAGS_BY_COMMAND: Readonly<Partial<Record<CliCommand, ReadonlySet<string>>>> = {
  find: new Set(["--lang", "--kind", "--file", "--max-results", "--budget", "--root", "--wait-ready", "--actor"]),
  verify: new Set(["--wait-ready", "--root", "--actor"]),
  shape: new Set(["--file", "--lang", "--budget", "--wait-ready", "--root", "--actor"]),
  callers: new Set(["--lang", "--max-callers", "--context", "--budget", "--wait-ready", "--root", "--actor"]),
  refs: new Set(["--lang", "--context", "--max-refs", "--budget", "--wait-ready", "--root", "--actor"]),
  outline: new Set(["--depth", "--match", "--kind", "--budget", "--root", "--wait-ready", "--actor"]),
  body: new Set(["--lang", "--max-lines", "--context", "--budget", "--root", "--wait-ready", "--actor"]),
  pack: new Set(["--budget", "--max-types", "--max-lines", "--max-callers", "--context", "--root", "--wait-ready", "--actor"]),
  warm: new Set(["--root", "--lang", "--actor"]),
};

function extractFlagValue(rest: readonly string[], flag: string): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--") {
      break;
    }
    if (arg === flag) {
      const next = rest[i + 1];
      if (next !== undefined && next.trim().length > 0 && !next.startsWith("--")) {
        found = next;
        i += 1;
      }
    } else if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      if (value.trim().length > 0) {
        found = value;
      }
    }
  }
  return found;
}

function stripTargetSpecFile(raw: string, stripSpec: boolean): string {
  if (!stripSpec) {
    return raw;
  }
  const dcolon = raw.indexOf("::");
  if (dcolon > 0) {
    return raw.slice(0, dcolon);
  }
  const lineMatch = /^(.*):(\d+)$/.exec(raw);
  if (lineMatch !== null && lineMatch[1].length > 0) {
    return lineMatch[1];
  }
  return raw;
}

/** Resolve which repository daemon should receive a recorded usage-error event,
 *  even when argument parsing stopped before `--root` or when invoked from an
 *  external working directory against an absolute/existing target path. */
function resolveUsageRepoRoot(
  command: CliCommand,
  rest: readonly string[],
  rootHint?: string,
  pathHint?: string,
): string {
  if (rootHint !== undefined && rootHint.trim().length > 0) {
    return canonicalRoot(rootHint);
  }
  if (COMMANDS_WITH_ROOT.has(command)) {
    const scannedRoot = extractFlagValue(rest, "--root");
    if (scannedRoot !== undefined) {
      return canonicalRoot(scannedRoot);
    }
  }
  const stripSpec = COMMANDS_WITH_TARGET_SPEC.has(command);
  const candidates: string[] = [];
  if (pathHint !== undefined && pathHint.trim().length > 0) {
    candidates.push(pathHint);
  }
  if (command === "shape" || command === "find") {
    const fileFlag = extractFlagValue(rest, "--file");
    if (fileFlag !== undefined) {
      candidates.push(fileFlag);
    }
  } else if (
    command === "verify" ||
    command === "outline" ||
    command === "body" ||
    command === "callers" ||
    command === "refs" ||
    command === "pack"
  ) {
    const valueFlags = VALUE_FLAGS_BY_COMMAND[command];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg.startsWith("-")) {
        if (valueFlags?.has(arg)) {
          const next = rest[i + 1];
          if (next !== undefined && !next.startsWith("--")) {
            i += 1;
          }
        }
        continue;
      }
      if (arg.trim().length > 0) {
        candidates.push(arg);
      }
    }
  }
  for (const raw of candidates) {
    const filePart = stripTargetSpecFile(raw, stripSpec);
    if (filePart.length === 0) {
      continue;
    }
    const resolved = path.isAbsolute(filePart) ? filePart : path.resolve(process.cwd(), filePart);
    if (path.isAbsolute(filePart) || fs.existsSync(resolved)) {
      return repoRootFor(resolved, process.cwd());
    }
  }
  return repoRootFor(process.cwd());
}

async function emitUsageError(
  command: CliCommand,
  message: string,
  json: boolean,
  rest: readonly string[] = [],
  rootHint?: string,
  pathHint?: string,
  actorHint?: string,
): Promise<void> {
  const env = failure(command, message);
  let outBytes = 0;
  if (json) {
    const emitted = `${JSON.stringify(env)}\n`;
    process.stdout.write(emitted);
    outBytes = Buffer.byteLength(emitted, "utf8");
  } else {
    process.stderr.write(`${message}\n`);
  }
  process.exitCode = EXIT_REFUSAL;
  if (!RECORDED_COMMANDS.has(command)) {
    return;
  }
  const repoRoot = resolveUsageRepoRoot(command, rest, rootHint, pathHint);
  const explicitActor = actorHint ?? normalizeActorFilter(extractFlagValue(rest, "--actor"));
  await tryRecordStat(repoRoot, {
    ts: Date.now(),
    actor: resolveActorId(process.env, explicitActor),
    command,
    ok: false,
    exitCode: EXIT_REFUSAL,
    errorCode: "usage",
    queryMs: 0,
    outBytes,
    batchCount: 1,
    truncated: false,
    shellCapExceeded: outBytes > SHELL_CAP_BYTES,
  });
}

function parseValueOption(
  rest: readonly string[],
  index: number,
  flagNames: readonly string[],
): { flag: string; value: string; nextIndex: number } | { flag: string; error: string } | undefined {
  const arg = rest[index];
  for (const flag of flagNames) {
    if (arg === flag) {
      const value = rest[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        return { flag, error: flag === "--actor" ? "--actor must not be empty" : `${flag} needs a value` };
      }
      return { flag, value, nextIndex: index + 1 };
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      if (value.length === 0) {
        return { flag, error: flag === "--actor" ? "--actor must not be empty" : `${flag} needs a value` };
      }
      return { flag, value, nextIndex: index };
    }
  }
  return undefined;
}

function parseNonNegativeInt(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function parsePositiveInt(raw: string): number | undefined {
  const n = parseNonNegativeInt(raw);
  return n !== undefined && n > 0 ? n : undefined;
}

function parseContextInt(raw: string): number | undefined {
  const n = parseNonNegativeInt(raw);
  return n !== undefined && n >= MIN_CONTEXT_LINES && n <= MAX_CONTEXT_LINES ? n : undefined;
}

const KNOWN_COMMANDS: readonly CliCommand[] = [
  "find",
  "verify",
  "shape",
  "callers",
  "refs",
  "outline",
  "body",
  "pack",
  "skill",
  "mcp",
  "antigravity",
  "stats",
  "warm",
  "status",
  "stop",
];

function asCommand(name: string | undefined): CliCommand | undefined {
  return KNOWN_COMMANDS.includes(name as CliCommand) ? (name as CliCommand) : undefined;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const command = argv[0];
  const rest = argv.slice(1);

  if (command === "--help" || command === "-h") {
    process.stdout.write(`${USAGE}\n`);
    process.exitCode = EXIT_OK;
    return;
  }

  if (command === "--version" || command === "-v") {
    process.stdout.write(`${C80_VERSION}\n`);
    process.exitCode = EXIT_OK;
    return;
  }

  if (command === undefined || command.startsWith("-")) {
    const env = failure("verify", `missing command\n\n${USAGE}`);
    if (json) {
      process.stdout.write(`${JSON.stringify(env)}\n`);
    } else {
      process.stderr.write(`${USAGE}\n`);
    }
    process.exitCode = EXIT_REFUSAL;
    return;
  }

  if (command === "verify") {
    const files: string[] = [];
    let remediate = false;
    let root: string | undefined;
    let actor: string | undefined;
    let noWait = false;
    let waitReadyMs = 45_000;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--remediate") {
        remediate = true;
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      const opt = parseValueOption(rest, i, ["--wait-ready", "--root", "--actor"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          const msg = opt.flag === "--wait-ready" ? "--wait-ready needs a numeric millisecond value" : opt.error;
          await emitUsageError("verify", msg, json, rest, root, files[0], actor);
          return;
        }
        if (opt.flag === "--wait-ready") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("verify", "--wait-ready needs a numeric millisecond value", json, rest, root, files[0], actor);
            return;
          }
          waitReadyMs = parsed;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("verify", "--actor must not be empty", json, rest, root, files[0], actor);
            return;
          }
          actor = normalized;
        } else {
          root = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("verify", `unknown option ${arg}`, json, rest, root, files[0], actor);
        return;
      }
      if (arg.trim().length === 0) {
        await emitUsageError("verify", "verify file argument must not be empty", json, rest, root, files[0], actor);
        return;
      }
      files.push(arg);
    }

    if (files.length === 0) {
      await emitUsageError("verify", "verify needs a file argument", json, rest, root, undefined, actor);
      return;
    }

    const outcome = await runVerify({
      file: files[0],
      files,
      workspaceRoot: process.cwd(),
      ...(root !== undefined ? { root } : {}),
      remediate,
      json,
      noWait,
      waitReadyMs,
      processStartMs: PROCESS_START_MS,
    });
    const verifyRes = outcome.envelope.result;
    let verifyLang: string | undefined;
    if (verifyRes !== undefined && typeof verifyRes === "object") {
      if ("batch" in verifyRes && verifyRes.batch === true) {
        const langs = new Set(
          verifyRes.results
            .map((it) => it.result?.languageId)
            .filter((l): l is string => typeof l === "string" && l.length > 0),
        );
        if (langs.size === 1) {
          verifyLang = [...langs][0];
        }
      } else if ("languageId" in verifyRes && typeof verifyRes.languageId === "string") {
        verifyLang = verifyRes.languageId;
      }
    }
    const wsRoot = outcome.envelope.meta.workspaceRoot;
    await emitRecordedOutcome("verify", outcome, json, {
      target:
        files.length === 1
          ? relativizePath(files[0], wsRoot, root)
          : files.map((f) => relativizePath(f, wsRoot, root)).join(", "),
      batchCount: files.length,
      languageId: verifyLang,
      truncated: false,
      ...(actor !== undefined ? { actor } : {}),
    });
    return;
  }

  if (command === "warm" || command === "status" || command === "stop") {
    let root: string | undefined;
    let lang: string | undefined;
    let actor: string | undefined;
    const allowedFlags = command === "warm" ? ["--root", "--lang", "--actor"] : ["--root"];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      const opt = parseValueOption(rest, i, allowedFlags);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError(command, opt.error, json, rest, root, undefined, actor);
          return;
        }
        if (opt.flag === "--root") {
          root = opt.value;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError(command, "--actor must not be empty", json, rest, root, undefined, actor);
            return;
          }
          actor = normalized;
        } else {
          const parsedLang = parseLanguageFlag(opt.value);
          if (parsedLang === undefined) {
            await emitUsageError(
              command,
              `invalid --lang '${opt.value}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
              json,
              rest,
              root,
              undefined,
              actor,
            );
            return;
          }
          lang = parsedLang;
        }
        i = opt.nextIndex;
        continue;
      }
      await emitUsageError(command, `unknown option ${arg}`, json, rest, root, undefined, actor);
      return;
    }
    if (command === "warm") {
      const outcome = await runWarm({ root, lang, processStartMs: PROCESS_START_MS });
      await emitRecordedOutcome("warm", outcome, json, {
        ...(lang !== undefined ? { target: `--lang ${lang}` } : {}),
        batchCount: 1,
        languageId: extractWarmLanguage(outcome.envelope.result, lang),
        truncated: false,
        ...(actor !== undefined ? { actor } : {}),
      });
      return;
    }
    const outcome =
      command === "status"
        ? await runStatus({ root, processStartMs: PROCESS_START_MS })
        : await runStop({ root, processStartMs: PROCESS_START_MS });
    if (json) {
      process.stdout.write(`${JSON.stringify(outcome.envelope)}\n`);
    } else {
      process.stdout.write(`${outcome.text}\n`);
    }
    process.exitCode = outcome.exitCode;
    return;
  }

  if (command === "find") {
    const queries: string[] = [];
    let lang: string | undefined;
    let kind: string | undefined;
    let file: string | undefined;
    let maxResults = DEFAULT_FIND_MAX_RESULTS;
    let budget = DEFAULT_FIND_BUDGET;
    let root: string | undefined;
    let actor: string | undefined;
    let waitReadyMs = 45_000;
    let noWait = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      const opt = parseValueOption(rest, i, [
        "--lang",
        "--kind",
        "--file",
        "--max-results",
        "--budget",
        "--root",
        "--wait-ready",
        "--actor",
      ]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("find", opt.error, json, rest, root, undefined, actor);
          return;
        }
        if (opt.flag === "--lang") {
          const parsedLang = parseLanguageFlag(opt.value);
          if (parsedLang === undefined) {
            await emitUsageError(
              "find",
              `invalid --lang '${opt.value}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
              json,
              rest,
              root,
              undefined,
              actor,
            );
            return;
          }
          lang = parsedLang;
        } else if (opt.flag === "--kind") {
          const parsedKind = parseFindKindFilter(opt.value);
          if (!parsedKind.ok) {
            await emitUsageError("find", parsedKind.message, json, rest, root, undefined, actor);
            return;
          }
          kind = opt.value;
        } else if (opt.flag === "--file") {
          if (opt.value.trim().length === 0) {
            await emitUsageError("find", "--file must not be empty", json, rest, root, undefined, actor);
            return;
          }
          file = opt.value;
        } else if (opt.flag === "--max-results") {
          const parsed = parsePositiveInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("find", "--max-results must be a positive integer", json, rest, root, undefined, actor);
            return;
          }
          maxResults = parsed;
        } else if (opt.flag === "--budget") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("find", "--budget must be a non-negative integer", json, rest, root, undefined, actor);
            return;
          }
          budget = parsed;
        } else if (opt.flag === "--wait-ready") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("find", "--wait-ready must be a non-negative integer", json, rest, root, undefined, actor);
            return;
          }
          waitReadyMs = parsed;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("find", "--actor must not be empty", json, rest, root, undefined, actor);
            return;
          }
          actor = normalized;
        } else {
          root = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("find", `unknown option ${arg}`, json, rest, root, undefined, actor);
        return;
      }
      if (arg.trim().length === 0) {
        await emitUsageError("find", "find query must not be empty", json, rest, root, undefined, actor);
        return;
      }
      queries.push(arg);
    }

    if (queries.length === 0) {
      await emitUsageError("find", "find needs at least one symbol query", json, rest, root, undefined, actor);
      return;
    }

    const outcome = await runFind({
      queries,
      ...(lang !== undefined ? { lang } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(file !== undefined ? { file } : {}),
      maxResults,
      budget,
      ...(root !== undefined ? { root } : {}),
      waitReadyMs,
      noWait,
      processStartMs: PROCESS_START_MS,
    });
    const findRes = outcome.envelope.result as FindResult | BatchFindResult | undefined;
    const findTruncated =
      findRes !== undefined && "batch" in findRes && findRes.batch === true
        ? findRes.truncated === true || findRes.results.some((item) => item.ok && item.result?.truncated === true)
        : findRes !== undefined && !("batch" in findRes) && findRes.truncated === true;
    const findLang =
      findRes !== undefined && "batch" in findRes && findRes.batch === true
        ? extractBatchLanguage(findRes.results) ?? lang
        : findRes !== undefined && !("batch" in findRes)
          ? findRes.languageId ?? lang
          : lang;
    await emitRecordedOutcome("find", outcome, json, {
      target: queries.join(", "),
      batchCount: queries.length,
      languageId: findLang,
      truncated: findTruncated,
      ...(actor !== undefined ? { actor } : {}),
    });
    return;
  }

  if (command === "shape") {
    const typeNames: string[] = [];
    let noDoc = false;
    let file: string | undefined;
    let lang: string | undefined;
    let root: string | undefined;
    let actor: string | undefined;
    let budget = DEFAULT_SHAPE_BUDGET;
    let budgetSpecified = false;
    let waitReadyMs = 45_000;
    let noWait = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      if (arg === "--no-doc") {
        noDoc = true;
        continue;
      }
      const opt = parseValueOption(rest, i, ["--file", "--lang", "--budget", "--wait-ready", "--root", "--actor"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("shape", opt.error, json, rest, root, file, actor);
          return;
        }
        if (opt.flag === "--file") {
          file = opt.value;
        } else if (opt.flag === "--lang") {
          const parsedLang = parseLanguageFlag(opt.value);
          if (parsedLang === undefined) {
            await emitUsageError(
              "shape",
              `invalid --lang '${opt.value}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
              json,
              rest,
              root,
              file,
              actor,
            );
            return;
          }
          lang = parsedLang;
        } else if (opt.flag === "--budget") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("shape", "--budget must be a non-negative integer", json, rest, root, file, actor);
            return;
          }
          budget = parsed;
          budgetSpecified = true;
        } else if (opt.flag === "--root") {
          root = opt.value;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("shape", "--actor must not be empty", json, rest, root, file, actor);
            return;
          }
          actor = normalized;
        } else {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("shape", "--wait-ready must be a non-negative integer", json, rest, root, file, actor);
            return;
          }
          waitReadyMs = parsed;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("shape", `unknown option ${arg}`, json, rest, root, file, actor);
        return;
      }
      if (arg.trim().length === 0) {
        await emitUsageError("shape", "shape type name must not be empty", json, rest, root, file, actor);
        return;
      }
      typeNames.push(arg);
    }
    if (typeNames.length === 0) {
      await emitUsageError("shape", "shape needs a type name", json, rest, root, file, actor);
      return;
    }
    const outcome = await runShape({
      typeName: typeNames[0],
      typeNames,
      ...(noDoc ? { noDoc: true } : {}),
      ...(file !== undefined ? { file } : {}),
      ...(lang !== undefined ? { lang } : {}),
      ...(root !== undefined ? { root } : {}),
      budget,
      budgetSpecified,
      waitReadyMs,
      noWait,
      processStartMs: PROCESS_START_MS,
    });
    const shapeRes = outcome.envelope.result as ShapeResult | BatchShapeResult | undefined;
    const shapeTruncated =
      shapeRes !== undefined && "batch" in shapeRes && shapeRes.batch === true
        ? shapeRes.results.some((item) => item.ok && Array.isArray(item.result?.dropped) && item.result.dropped.length > 0)
        : shapeRes !== undefined && !("batch" in shapeRes) && Array.isArray(shapeRes.dropped) && shapeRes.dropped.length > 0;
    const shapeLang =
      shapeRes !== undefined && "batch" in shapeRes && shapeRes.batch === true
        ? extractBatchLanguage(shapeRes.results) ?? lang
        : shapeRes !== undefined && !("batch" in shapeRes)
          ? shapeRes.languageId ?? lang
          : lang;
    await emitRecordedOutcome("shape", outcome, json, {
      target: typeNames.join(", "),
      batchCount: typeNames.length,
      languageId: shapeLang,
      truncated: shapeTruncated,
      ...(actor !== undefined ? { actor } : {}),
    });
    return;
  }

  if (command === "callers") {
    const targets: string[] = [];
    let lang: string | undefined;
    let usages = false;
    let context: number | undefined;
    let reach = false;
    let noTests = false;
    let maxCallers = DEFAULT_MAX_CALLERS;
    let budget = DEFAULT_CALLERS_BUDGET;
    let budgetSpecified = false;
    let root: string | undefined;
    let actor: string | undefined;
    let waitReadyMs = 45_000;
    let noWait = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--usages") {
        usages = true;
        continue;
      }
      if (arg === "--reach") {
        reach = true;
        continue;
      }
      if (arg === "--no-tests") {
        noTests = true;
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      const opt = parseValueOption(rest, i, ["--lang", "--max-callers", "--context", "--budget", "--wait-ready", "--root", "--actor"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          const errMsg =
            opt.flag === "--budget"
              ? `${opt.error} (--budget must be a non-negative integer)`
              : opt.error;
          await emitUsageError("callers", errMsg, json, rest, root, targets[0], actor);
          return;
        }
        if (opt.flag === "--lang") {
          const parsedLang = parseLanguageFlag(opt.value);
          if (parsedLang === undefined) {
            await emitUsageError(
              "callers",
              `invalid --lang '${opt.value}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
              json,
              rest,
              root,
              targets[0],
              actor,
            );
            return;
          }
          lang = parsedLang;
        } else if (opt.flag === "--max-callers") {
          const parsed = parsePositiveInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("callers", "--max-callers must be a positive integer", json, rest, root, targets[0], actor);
            return;
          }
          maxCallers = parsed;
        } else if (opt.flag === "--context") {
          const parsed = parseContextInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError(
              "callers",
              `--context must be an integer between ${MIN_CONTEXT_LINES} and ${MAX_CONTEXT_LINES}`,
              json,
              rest,
              root,
              targets[0],
              actor,
            );
            return;
          }
          context = parsed;
        } else if (opt.flag === "--budget") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("callers", "--budget must be a non-negative integer", json, rest, root, targets[0], actor);
            return;
          }
          budget = parsed;
          budgetSpecified = true;
        } else if (opt.flag === "--wait-ready") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("callers", "--wait-ready must be a non-negative integer", json, rest, root, targets[0], actor);
            return;
          }
          waitReadyMs = parsed;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("callers", "--actor must not be empty", json, rest, root, targets[0], actor);
            return;
          }
          actor = normalized;
        } else {
          root = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("callers", `unknown option ${arg}`, json, rest, root, targets[0], actor);
        return;
      }
      if (arg.trim().length === 0) {
        await emitUsageError("callers", "callers target must not be empty", json, rest, root, targets[0], actor);
        return;
      }
      targets.push(arg);
    }

    if (context !== undefined && !usages) {
      await emitUsageError("callers", "--context requires --usages on callers", json, rest, root, targets[0], actor);
      return;
    }
    if (targets.length === 0) {
      await emitUsageError("callers", "callers needs a target (<file>::<symbol> or <file>:<line>)", json, rest, root, targets[0], actor);
      return;
    }

    const outcome = await runCallers({
      target: targets[0],
      targets,
      ...(lang !== undefined ? { lang } : {}),
      usages,
      ...(context !== undefined ? { context } : {}),
      reach,
      noTests,
      maxCallers,
      budget,
      budgetSpecified,
      ...(root !== undefined ? { root } : {}),
      waitReadyMs,
      noWait,
      processStartMs: PROCESS_START_MS,
    });
    const callersRes = outcome.envelope.result as CallersResult | BatchCallersResult | undefined;
    const callersTruncated =
      callersRes !== undefined && "batch" in callersRes && callersRes.batch === true
        ? callersRes.truncated === true ||
          (callersRes.omittedCount ?? 0) > 0 ||
          callersRes.results.some((item) => item.ok && item.result?.truncated === true)
        : callersRes !== undefined && !("batch" in callersRes) && callersRes.truncated === true;
    const callersLang =
      callersRes !== undefined && "batch" in callersRes && callersRes.batch === true
        ? extractBatchLanguage(callersRes.results)
        : callersRes !== undefined && !("batch" in callersRes)
          ? callersRes.languageId
          : undefined;
    await emitRecordedOutcome("callers", outcome, json, {
      target: targets.map((t) => relativizeTargetSpec(t, outcome.envelope.meta.workspaceRoot, root)).join(", "),
      batchCount: targets.length,
      languageId: callersLang,
      truncated: callersTruncated,
      ...(actor !== undefined ? { actor } : {}),
    });
    return;
  }

  if (command === "refs") {
    const targets: string[] = [];
    let lang: string | undefined;
    let noTests = false;
    let noDef = false;
    let context = DEFAULT_REFS_CONTEXT;
    let maxRefs = DEFAULT_REFS_MAX;
    let budget = DEFAULT_REFS_BUDGET;
    let root: string | undefined;
    let actor: string | undefined;
    let waitReadyMs = 45_000;
    let noWait = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--no-tests") {
        noTests = true;
        continue;
      }
      if (arg === "--no-def") {
        noDef = true;
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      const opt = parseValueOption(rest, i, ["--lang", "--context", "--max-refs", "--budget", "--wait-ready", "--root", "--actor"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("refs", opt.error, json, rest, root, targets[0], actor);
          return;
        }
        if (opt.flag === "--lang") {
          const parsedLang = parseLanguageFlag(opt.value);
          if (parsedLang === undefined) {
            await emitUsageError(
              "refs",
              `invalid --lang '${opt.value}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
              json,
              rest,
              root,
              targets[0],
              actor,
            );
            return;
          }
          lang = parsedLang;
        } else if (opt.flag === "--context") {
          const parsed = parseContextInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError(
              "refs",
              `--context must be an integer between ${MIN_CONTEXT_LINES} and ${MAX_CONTEXT_LINES}`,
              json,
              rest,
              root,
              targets[0],
              actor,
            );
            return;
          }
          context = parsed;
        } else if (opt.flag === "--max-refs") {
          const parsed = parsePositiveInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("refs", "--max-refs must be a positive integer", json, rest, root, targets[0], actor);
            return;
          }
          maxRefs = parsed;
        } else if (opt.flag === "--budget") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("refs", "--budget must be a non-negative integer", json, rest, root, targets[0], actor);
            return;
          }
          budget = parsed;
        } else if (opt.flag === "--wait-ready") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("refs", "--wait-ready must be a non-negative integer", json, rest, root, targets[0], actor);
            return;
          }
          waitReadyMs = parsed;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("refs", "--actor must not be empty", json, rest, root, targets[0], actor);
            return;
          }
          actor = normalized;
        } else {
          root = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("refs", `unknown option ${arg}`, json, rest, root, targets[0], actor);
        return;
      }
      if (arg.trim().length === 0) {
        await emitUsageError("refs", "refs target must not be empty", json, rest, root, targets[0], actor);
        return;
      }
      targets.push(arg);
    }

    if (targets.length === 0) {
      await emitUsageError(
        "refs",
        "refs needs a target (<file>::<symbol>, <file>::<Type>::<member>, <file>::<Type>.<member>, or <file>:<line>)",
        json,
        rest,
        root,
        targets[0],
        actor,
      );
      return;
    }

    const outcome = await runRefs({
      target: targets[0],
      targets,
      ...(lang !== undefined ? { lang } : {}),
      noTests,
      noDef,
      context,
      maxRefs,
      budget,
      ...(root !== undefined ? { root } : {}),
      waitReadyMs,
      noWait,
      processStartMs: PROCESS_START_MS,
    });
    const refsRes = outcome.envelope.result as RefsResult | BatchRefsResult | undefined;
    const refsTruncated =
      refsRes !== undefined && "batch" in refsRes && refsRes.batch === true
        ? refsRes.truncated === true ||
          (refsRes.omittedCount ?? 0) > 0 ||
          refsRes.results.some((item) => item.ok && item.result?.truncated === true)
        : refsRes !== undefined && !("batch" in refsRes) && refsRes.truncated === true;
    const refsLang =
      refsRes !== undefined && "batch" in refsRes && refsRes.batch === true
        ? extractBatchLanguage(refsRes.results)
        : refsRes !== undefined && !("batch" in refsRes)
          ? refsRes.languageId
          : undefined;
    await emitRecordedOutcome("refs", outcome, json, {
      target: targets.map((t) => relativizeTargetSpec(t, outcome.envelope.meta.workspaceRoot, root)).join(", "),
      batchCount: targets.length,
      languageId: refsLang,
      truncated: refsTruncated,
      ...(actor !== undefined ? { actor } : {}),
    });
    return;
  }

  if (command === "outline") {
    const files: string[] = [];
    let exportedOnly = false;
    let noDoc = false;
    let comments = false;
    let exportedSpecified = false;
    let allSpecified = false;
    let depth = DEFAULT_OUTLINE_DEPTH;
    let depthSpecified = false;
    let match: string | undefined;
    let kind: string | undefined;
    let budget = DEFAULT_OUTLINE_BUDGET;
    let budgetSpecified = false;
    let root: string | undefined;
    let actor: string | undefined;
    let waitReadyMs = 45_000;
    let noWait = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--no-doc") {
        noDoc = true;
        continue;
      }
      if (arg === "--comments") {
        comments = true;
        continue;
      }
      if (arg === "--exported") {
        if (allSpecified) {
          await emitUsageError("outline", "--all and --exported cannot be combined", json, rest, root, files[0], actor);
          return;
        }
        exportedOnly = true;
        exportedSpecified = true;
        continue;
      }
      if (arg === "--all") {
        if (exportedOnly) {
          await emitUsageError("outline", "--all and --exported cannot be combined", json, rest, root, files[0], actor);
          return;
        }
        exportedOnly = false;
        exportedSpecified = true;
        allSpecified = true;
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      const opt = parseValueOption(rest, i, ["--depth", "--match", "--kind", "--budget", "--root", "--wait-ready", "--actor"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("outline", opt.error, json, rest, root, files[0], actor);
          return;
        }
        if (opt.flag === "--depth") {
          const parsed = parsePositiveInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("outline", "--depth must be a positive integer", json, rest, root, files[0], actor);
            return;
          }
          depth = parsed;
          depthSpecified = true;
        } else if (opt.flag === "--match") {
          const compiled = compileOutlineMatchPattern(opt.value);
          if (!compiled.ok) {
            await emitUsageError("outline", compiled.message, json, rest, root, files[0], actor);
            return;
          }
          match = compiled.pattern;
        } else if (opt.flag === "--kind") {
          const parsedKinds = parseOutlineKindFilter(opt.value);
          if (!parsedKinds.ok) {
            await emitUsageError("outline", parsedKinds.message, json, rest, root, files[0], actor);
            return;
          }
          kind = opt.value;
        } else if (opt.flag === "--budget") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("outline", "--budget must be a non-negative integer", json, rest, root, files[0], actor);
            return;
          }
          budget = parsed;
          budgetSpecified = true;
        } else if (opt.flag === "--wait-ready") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("outline", "--wait-ready must be a non-negative integer", json, rest, root, files[0], actor);
            return;
          }
          waitReadyMs = parsed;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("outline", "--actor must not be empty", json, rest, root, files[0], actor);
            return;
          }
          actor = normalized;
        } else {
          root = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("outline", `unknown option ${arg}`, json, rest, root, files[0], actor);
        return;
      }
      if (arg.trim().length === 0) {
        await emitUsageError("outline", "outline file path must not be empty", json, rest, root, files[0], actor);
        return;
      }
      files.push(arg);
    }

    if (files.length === 0) {
      await emitUsageError("outline", "outline needs at least one file argument", json, rest, root, files[0], actor);
      return;
    }

    const commentsConflict = !comments
      ? undefined
      : !json
        ? "--comments needs --json"
        : noDoc
          ? "--comments and --no-doc cannot be combined"
          : budget > 0 && budgetSpecified
            ? "--comments output is never truncated; drop --budget or pass --budget 0"
            : undefined;
    if (commentsConflict !== undefined) {
      await emitUsageError("outline", commentsConflict, json, rest, root, files[0], actor);
      return;
    }

    const outcome = await runOutline({
      files,
      exportedOnly,
      exportedSpecified,
      depth,
      depthSpecified,
      ...(noDoc ? { noDoc: true } : {}),
      ...(comments ? { comments: true } : {}),
      ...(match !== undefined ? { match } : {}),
      ...(kind !== undefined ? { kind } : {}),
      budget,
      budgetSpecified,
      ...(root !== undefined ? { root } : {}),
      waitReadyMs,
      noWait,
      processStartMs: PROCESS_START_MS,
    });
    const outlineRes = outcome.envelope.result as OutlineResult | BatchOutlineResult | undefined;
    const outlineTruncated =
      outlineRes !== undefined && "batch" in outlineRes && outlineRes.batch === true
        ? outlineRes.results.some((item) => item.ok && item.result?.truncated === true) ||
          (outlineRes.omittedFiles ?? 0) > 0
        : outlineRes !== undefined && !("batch" in outlineRes) && outlineRes.truncated === true;
    const outlineLang =
      outlineRes !== undefined && "batch" in outlineRes && outlineRes.batch === true
        ? extractBatchLanguage(outlineRes.results)
        : outlineRes !== undefined && !("batch" in outlineRes)
          ? outlineRes.languageId
          : undefined;
    await emitRecordedOutcome("outline", outcome, json, {
      target: files.map((f) => relativizePath(f, outcome.envelope.meta.workspaceRoot, root)).join(", "),
      batchCount: files.length,
      languageId: outlineLang,
      truncated: outlineTruncated,
      ...(actor !== undefined ? { actor } : {}),
    });
    return;
  }

  if (command === "body") {
    const targets: string[] = [];
    let lang: string | undefined;
    let noDoc = false;
    let maxLines = DEFAULT_BODY_MAX_LINES;
    let context = 0;
    let budget = DEFAULT_BODY_BUDGET;
    let raw = false;
    let withImports = false;
    let root: string | undefined;
    let actor: string | undefined;
    let waitReadyMs = 45_000;
    let noWait = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--no-doc") {
        noDoc = true;
        continue;
      }
      if (arg === "--raw") {
        raw = true;
        continue;
      }
      if (arg === "--with-imports") {
        withImports = true;
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      const opt = parseValueOption(rest, i, ["--lang", "--max-lines", "--context", "--budget", "--root", "--wait-ready", "--actor"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("body", opt.error, json, rest, root, targets[0], actor);
          return;
        }
        if (opt.flag === "--lang") {
          const parsedLang = parseLanguageFlag(opt.value);
          if (parsedLang === undefined) {
            await emitUsageError(
              "body",
              `invalid --lang '${opt.value}'; expected one of: ${VALID_LANGUAGE_FLAG_LIST}`,
              json,
              rest,
              root,
              targets[0],
              actor,
            );
            return;
          }
          lang = parsedLang;
        } else if (opt.flag === "--max-lines") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("body", "--max-lines must be a non-negative integer", json, rest, root, targets[0], actor);
            return;
          }
          maxLines = parsed;
        } else if (opt.flag === "--context") {
          const parsed = parseContextInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError(
              "body",
              `--context must be an integer between ${MIN_CONTEXT_LINES} and ${MAX_CONTEXT_LINES}`,
              json,
              rest,
              root,
              targets[0],
              actor,
            );
            return;
          }
          context = parsed;
        } else if (opt.flag === "--budget") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("body", "--budget must be a non-negative integer", json, rest, root, targets[0], actor);
            return;
          }
          budget = parsed;
        } else if (opt.flag === "--wait-ready") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("body", "--wait-ready must be a non-negative integer", json, rest, root, targets[0], actor);
            return;
          }
          waitReadyMs = parsed;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("body", "--actor must not be empty", json, rest, root, targets[0], actor);
            return;
          }
          actor = normalized;
        } else {
          root = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("body", `unknown option ${arg}`, json, rest, root, targets[0], actor);
        return;
      }
      if (arg.trim().length === 0) {
        await emitUsageError("body", "body target must not be empty", json, rest, root, targets[0], actor);
        return;
      }
      targets.push(arg);
    }

    if (targets.length === 0) {
      await emitUsageError("body", "body needs at least one target (<file>::<symbol> or <file>:<line>)", json, rest, root, targets[0], actor);
      return;
    }

    const outcome = await runBody({
      targets,
      ...(lang !== undefined ? { lang } : {}),
      noDoc,
      maxLines,
      context,
      budget,
      raw,
      withImports,
      ...(root !== undefined ? { root } : {}),
      waitReadyMs,
      noWait,
      processStartMs: PROCESS_START_MS,
    });
    const bodyRes = outcome.envelope.result as BodyResult | BatchBodyResult | undefined;
    const bodyTruncated =
      bodyRes !== undefined && "batch" in bodyRes && bodyRes.batch === true
        ? bodyRes.truncated === true ||
          bodyRes.results.some(
            (item) => item.ok && (item.result?.truncated === true || item.result?.imports?.truncated === true),
          )
        : bodyRes !== undefined &&
          !("batch" in bodyRes) &&
          (bodyRes.truncated === true || bodyRes.imports?.truncated === true);
    const bodyLang =
      bodyRes !== undefined && "batch" in bodyRes && bodyRes.batch === true
        ? extractBatchLanguage(bodyRes.results)
        : bodyRes !== undefined && !("batch" in bodyRes)
          ? bodyRes.languageId
          : undefined;
    await emitRecordedOutcome("body", outcome, json, {
      target: targets.map((t) => relativizeTargetSpec(t, outcome.envelope.meta.workspaceRoot, root)).join(", "),
      batchCount: targets.length,
      languageId: bodyLang,
      truncated: bodyTruncated,
      ...(actor !== undefined ? { actor } : {}),
    });
    return;
  }

  if (command === "pack") {
    let target: string | undefined;
    let budget = DEFAULT_PACK_BUDGET;
    let maxTypes = DEFAULT_PACK_MAX_TYPES;
    let maxLines = DEFAULT_PACK_MAX_LINES;
    let maxCallers = DEFAULT_PACK_MAX_CALLERS;
    let context: number | undefined;
    let withImports = false;
    let noShapes = false;
    let noReach = false;
    let noCallers = false;
    let noTests = false;
    let usages = false;
    let root: string | undefined;
    let actor: string | undefined;
    let waitReadyMs = 45_000;
    let noWait = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--with-imports") {
        withImports = true;
        continue;
      }
      if (arg === "--no-shapes") {
        noShapes = true;
        continue;
      }
      if (arg === "--no-reach") {
        noReach = true;
        continue;
      }
      if (arg === "--no-callers") {
        noCallers = true;
        continue;
      }
      if (arg === "--no-tests") {
        noTests = true;
        continue;
      }
      if (arg === "--usages") {
        usages = true;
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      const opt = parseValueOption(rest, i, [
        "--budget",
        "--max-types",
        "--max-lines",
        "--max-callers",
        "--context",
        "--root",
        "--wait-ready",
        "--actor",
      ]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("pack", opt.error, json, rest, root, target, actor);
          return;
        }
        if (opt.flag === "--budget") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("pack", "--budget must be a non-negative integer", json, rest, root, target, actor);
            return;
          }
          budget = parsed;
        } else if (opt.flag === "--max-types") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("pack", "--max-types must be a non-negative integer", json, rest, root, target, actor);
            return;
          }
          maxTypes = parsed;
        } else if (opt.flag === "--max-lines") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("pack", "--max-lines must be a non-negative integer", json, rest, root, target, actor);
            return;
          }
          maxLines = parsed;
        } else if (opt.flag === "--max-callers") {
          const parsed = parsePositiveInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("pack", "--max-callers must be a positive integer", json, rest, root, target, actor);
            return;
          }
          maxCallers = parsed;
        } else if (opt.flag === "--context") {
          const parsed = parseContextInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError(
              "pack",
              `--context must be an integer between ${MIN_CONTEXT_LINES} and ${MAX_CONTEXT_LINES}`,
              json,
              rest,
              root,
              target,
              actor,
            );
            return;
          }
          context = parsed;
        } else if (opt.flag === "--wait-ready") {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("pack", "--wait-ready must be a non-negative integer", json, rest, root, target, actor);
            return;
          }
          waitReadyMs = parsed;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("pack", "--actor must not be empty", json, rest, root, target, actor);
            return;
          }
          actor = normalized;
        } else {
          root = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("pack", `unknown option ${arg}`, json, rest, root, target, actor);
        return;
      }
      if (target === undefined) {
        target = arg;
        continue;
      }
      await emitUsageError("pack", `unexpected argument ${arg}`, json, rest, root, target, actor);
      return;
    }

    if (usages && noCallers) {
      await emitUsageError("pack", "--usages cannot be combined with --no-callers", json, rest, root, target, actor);
      return;
    }
    if (target === undefined || target.trim().length === 0) {
      await emitUsageError("pack", "pack needs a target (<file>::<symbol> or <file>:<line>)", json, rest, root, target, actor);
      return;
    }

    const outcome = await runPack({
      target,
      budget,
      maxTypes,
      maxLines,
      maxCallers,
      ...(context !== undefined ? { context } : {}),
      withImports,
      noShapes,
      noReach,
      noCallers,
      noTests,
      usages,
      ...(root !== undefined ? { root } : {}),
      waitReadyMs,
      noWait,
      processStartMs: PROCESS_START_MS,
    });
    const packRes = outcome.envelope.result as PackResult | undefined;
    const packTruncated =
      packRes !== undefined &&
      (packRes.body.truncated === true ||
        packRes.imports?.truncated === true ||
        packRes.callers?.truncated === true ||
        packRes.budget.truncated === true ||
        packRes.budget.dropped.some(
          (d) => d.cause === "budget" || d.cause === "max-types" || d.cause === "truncated",
        ));
    await emitRecordedOutcome("pack", outcome, json, {
      target: relativizeTargetSpec(target, outcome.envelope.meta.workspaceRoot, root),
      batchCount: 1,
      languageId: packRes?.body.languageId,
      truncated: packTruncated,
      ...(actor !== undefined ? { actor } : {}),
    });
    return;
  }

  if (command === "skill") {
    let pointer = false;
    let install = false;
    let target: SkillInstallTarget = "auto";
    let targetSpecified = false;
    let dir: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--pointer") {
        pointer = true;
        continue;
      }
      if (arg === "--install") {
        install = true;
        continue;
      }
      const opt = parseValueOption(rest, i, ["--target", "--dir"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("skill", opt.error, json);
          return;
        }
        if (opt.flag === "--target") {
          if (opt.value !== "auto" && opt.value !== "claude" && opt.value !== "agents" && opt.value !== "all") {
            await emitUsageError("skill", "--target must be one of: auto, all, claude, agents", json);
            return;
          }
          target = opt.value;
          targetSpecified = true;
        } else {
          dir = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      await emitUsageError("skill", `unknown option ${arg}`, json);
      return;
    }

    if (pointer && install) {
      await emitUsageError("skill", "--pointer and --install cannot be used together", json);
      return;
    }
    if (!install && (targetSpecified || dir !== undefined)) {
      await emitUsageError("skill", "--target and --dir require --install", json);
      return;
    }

    const outcome = runSkill({
      mode: install ? "install" : pointer ? "pointer" : "print",
      target,
      ...(dir !== undefined ? { dir } : {}),
      processStartMs: PROCESS_START_MS,
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(outcome.envelope)}\n`);
    } else if (outcome.exitCode !== EXIT_OK) {
      process.stderr.write(`${outcome.text}\n`);
    } else {
      process.stdout.write(`${outcome.text}\n`);
    }
    process.exitCode = outcome.exitCode;
    return;
  }

  if (command === "mcp") {
    for (const arg of rest) {
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      await emitUsageError("mcp", `unknown option ${arg}`, json);
      return;
    }
    process.exitCode = await runMcpServer();
    return;
  }

  if (command === "antigravity") {
    let action: AntigravityAction | undefined;
    let dir: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      const opt = parseValueOption(rest, i, ["--dir"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("antigravity", opt.error, json);
          return;
        }
        dir = opt.value;
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        await emitUsageError("antigravity", `unknown option ${arg}`, json);
        return;
      }
      if (action === undefined && (arg === "install" || arg === "uninstall")) {
        action = arg;
        continue;
      }
      await emitUsageError("antigravity", `expected 'install' or 'uninstall', got '${arg}'`, json);
      return;
    }
    if (action === undefined) {
      await emitUsageError("antigravity", "antigravity needs an action: install or uninstall", json);
      return;
    }
    const outcome = runAntigravity({
      action,
      ...(dir !== undefined ? { dir } : {}),
      processStartMs: PROCESS_START_MS,
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(outcome.envelope)}\n`);
    } else if (outcome.exitCode !== EXIT_OK) {
      process.stderr.write(`${outcome.text}\n`);
    } else {
      process.stdout.write(`${outcome.text}\n`);
    }
    process.exitCode = outcome.exitCode;
    return;
  }

  if (command === "stats") {
    let root: string | undefined;
    let actor: string | undefined;
    let since: string | undefined;
    let recent: number | undefined;
    let reset = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--help" || arg === "-h") {
        process.stdout.write(`${USAGE}\n`);
        process.exitCode = EXIT_OK;
        return;
      }
      if (arg === "--json") {
        continue;
      }
      if (arg === "--reset") {
        reset = true;
        continue;
      }
      const opt = parseValueOption(rest, i, ["--root", "--actor", "--since", "--recent"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          await emitUsageError("stats", opt.error, json);
          return;
        }
        if (opt.flag === "--root") {
          root = opt.value;
        } else if (opt.flag === "--actor") {
          const normalized = normalizeActorFilter(opt.value);
          if (normalized === undefined) {
            await emitUsageError("stats", "--actor must not be empty", json);
            return;
          }
          actor = normalized;
        } else if (opt.flag === "--since") {
          if (parseSinceArg(opt.value) === null) {
            await emitUsageError(
              "stats",
              `invalid --since value '${opt.value}'; expected duration (e.g. 30m, 2h, 90s, 1d) or ISO-8601 timestamp`,
              json,
            );
            return;
          }
          since = opt.value;
        } else {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            await emitUsageError("stats", "--recent must be a non-negative integer", json);
            return;
          }
          recent = parsed;
        }
        i = opt.nextIndex;
        continue;
      }
      await emitUsageError("stats", arg.startsWith("-") ? `unknown option ${arg}` : `unexpected argument ${arg}`, json);
      return;
    }

    const outcome = await runStats({
      ...(root !== undefined ? { root } : {}),
      ...(actor !== undefined ? { actor } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(recent !== undefined ? { recent } : {}),
      reset,
      processStartMs: PROCESS_START_MS,
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(outcome.envelope)}\n`);
    } else if (outcome.exitCode !== EXIT_OK) {
      process.stderr.write(`${outcome.text}\n`);
    } else {
      process.stdout.write(`${outcome.text}\n`);
    }
    process.exitCode = outcome.exitCode;
    return;
  }

  // Unknown command. Refuse honestly and name the command.
  const env = failure(asCommand(command) ?? "verify", `unknown command ${command}\n\n${USAGE}`);
  if (json) {
    process.stdout.write(`${JSON.stringify(env)}\n`);
  } else {
    process.stderr.write(`${USAGE}\n`);
  }
  process.exitCode = EXIT_REFUSAL;
}

void main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exitCode = EXIT_REFUSAL;
});
