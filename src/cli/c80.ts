/**
 * `c80` — the thin CLI client. Dispatches `verify`, `shape`, `warm`, `status`,
 * and `stop`, spawning `c80d` on demand for LSP-backed commands. Keep this file
 * a dispatcher: parsing and printing live here, real work lives in
 * `src/cli/commands/*`.
 */
import * as fs from "fs";
import * as path from "path";
import { runVerify } from "./commands/verify";
import { runStatus, runStop, runWarm } from "./commands/daemon";
import { runShape } from "./commands/shape";
import { CliCommand, CliEnvelope, EXIT_OK, EXIT_REFUSAL } from "./protocol";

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
  verify <file> [--remediate] [--json] [--wait-ready <ms>] [--no-wait]
  shape <TypeName> [--file <path>|--lang <id>] [--budget <tokens>] [--wait-ready <ms>] [--no-wait] [--json]
  warm [--root <dir>] [--lang <id>] [--json]
  status [--root <dir>] [--json]
  stop [--root <dir>] [--json]

Options:
  -h, --help  Show usage and exit`;

function failure(command: CliCommand, message: string): CliEnvelope<never> {
  return {
    ok: false,
    command,
    error: { code: "usage", message },
    meta: { workspaceRoot: realPath(process.cwd()), queryMs: 0, warnings: [] },
  };
}

function emitUsageError(command: CliCommand, message: string, json: boolean): void {
  const env = failure(command, message);
  if (json) {
    process.stdout.write(`${JSON.stringify(env)}\n`);
  } else {
    process.stderr.write(`${message}\n`);
  }
  process.exitCode = EXIT_REFUSAL;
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
        return { flag, error: `${flag} needs a value` };
      }
      return { flag, value, nextIndex: index + 1 };
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      if (value.length === 0) {
        return { flag, error: `${flag} needs a value` };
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

const KNOWN_COMMANDS: readonly CliCommand[] = ["verify", "shape", "warm", "status", "stop"];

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
    let file: string | undefined;
    let remediate = false;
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
      const opt = parseValueOption(rest, i, ["--wait-ready"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          emitUsageError("verify", "--wait-ready needs a numeric millisecond value", json);
          return;
        }
        const parsed = parseNonNegativeInt(opt.value);
        if (parsed === undefined) {
          emitUsageError("verify", "--wait-ready needs a numeric millisecond value", json);
          return;
        }
        waitReadyMs = parsed;
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        emitUsageError("verify", `unknown option ${arg}`, json);
        return;
      }
      if (file === undefined) {
        file = arg;
        continue;
      }
      emitUsageError("verify", `unexpected argument ${arg}`, json);
      return;
    }

    if (file === undefined) {
      emitUsageError("verify", "verify needs a file argument", json);
      return;
    }

    const outcome = await runVerify({
      file,
      workspaceRoot: process.cwd(),
      remediate,
      json,
      noWait,
      waitReadyMs,
      processStartMs: PROCESS_START_MS,
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(outcome.envelope)}\n`);
    } else {
      process.stdout.write(`${outcome.text}\n`);
    }
    process.exitCode = outcome.exitCode;
    return;
  }

  if (command === "warm" || command === "status" || command === "stop") {
    let root: string | undefined;
    let lang: string | undefined;
    const allowedFlags = command === "warm" ? ["--root", "--lang"] : ["--root"];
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
          emitUsageError(command, opt.error, json);
          return;
        }
        if (opt.flag === "--root") {
          root = opt.value;
        } else {
          lang = opt.value;
        }
        i = opt.nextIndex;
        continue;
      }
      emitUsageError(command, `unknown option ${arg}`, json);
      return;
    }
    const outcome =
      command === "warm"
        ? await runWarm({ root, lang, processStartMs: PROCESS_START_MS })
        : command === "status"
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

  if (command === "shape") {
    let typeName: string | undefined;
    let file: string | undefined;
    let lang: string | undefined;
    let budget = 600;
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
      const opt = parseValueOption(rest, i, ["--file", "--lang", "--budget", "--wait-ready"]);
      if (opt !== undefined) {
        if ("error" in opt) {
          emitUsageError("shape", opt.error, json);
          return;
        }
        if (opt.flag === "--file") {
          file = opt.value;
        } else if (opt.flag === "--lang") {
          lang = opt.value;
        } else if (opt.flag === "--budget") {
          const parsed = parsePositiveInt(opt.value);
          if (parsed === undefined) {
            emitUsageError("shape", "--budget must be a positive integer", json);
            return;
          }
          budget = parsed;
        } else {
          const parsed = parseNonNegativeInt(opt.value);
          if (parsed === undefined) {
            emitUsageError("shape", "--wait-ready must be a non-negative integer", json);
            return;
          }
          waitReadyMs = parsed;
        }
        i = opt.nextIndex;
        continue;
      }
      if (arg.startsWith("-")) {
        emitUsageError("shape", `unknown option ${arg}`, json);
        return;
      }
      if (typeName === undefined) {
        typeName = arg;
        continue;
      }
      emitUsageError("shape", `unexpected argument ${arg}`, json);
      return;
    }
    if (typeName === undefined) {
      emitUsageError("shape", "shape needs a type name", json);
      return;
    }
    const outcome = await runShape({
      typeName,
      ...(file !== undefined ? { file } : {}),
      ...(lang !== undefined ? { lang } : {}),
      budget,
      waitReadyMs,
      noWait,
      processStartMs: PROCESS_START_MS,
    });
    if (json) {
      process.stdout.write(`${JSON.stringify(outcome.envelope)}\n`);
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
