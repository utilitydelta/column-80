/**
 * `c80` — the thin CLI client. Phase 1 dispatches `verify` with zero LSP.
 * Phase 2 adds the `c80d` auto-spawn and `warm`/`status`/`stop`; phase 3 adds
 * `shape`. Keep this file a dispatcher: parsing and printing live here, real
 * work lives in `src/cli/commands/*`.
 */
import * as fs from "fs";
import * as path from "path";
import { runVerify } from "./commands/verify";
import { runStatus, runStop, runWarm } from "./commands/daemon";
import { runShape } from "./commands/shape";
import { CliCommand, CliEnvelope } from "./protocol";
import { EXIT_REFUSAL } from "./protocol";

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
  shape <TypeName> [--file <path>|--lang <id>] [--budget <tokens>] [--json]
  warm [--root <dir>] [--lang <id>] [--json]
  status [--root <dir>] [--json]
  stop [--root <dir>] [--json]`;

function failure(command: CliCommand, message: string): CliEnvelope<never> {
  return {
    ok: false,
    command,
    error: { code: "usage", message },
    meta: { workspaceRoot: realPath(process.cwd()), queryMs: 0, warnings: [] },
  };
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
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--json") {
        continue;
      }
      if (arg === "--remediate") {
        remediate = true;
        continue;
      }
      if (arg === "--no-wait") {
        continue; // verify without --remediate never waits on an LSP
      }
      if (arg === "--wait-ready") {
        const value = rest[i + 1];
        if (value === undefined || !/^\d+$/.test(value)) {
          const env = failure("verify", "--wait-ready needs a numeric millisecond value");
          if (json) {
            process.stdout.write(`${JSON.stringify(env)}\n`);
          } else {
            process.stderr.write("--wait-ready needs a numeric millisecond value\n");
          }
          process.exitCode = EXIT_REFUSAL;
          return;
        }
        i += 1; // accepted for CLI-shape parity; zero-LSP verify ignores it
        continue;
      }
      if (arg.startsWith("--wait-ready=")) {
        if (!/^\d+$/.test(arg.slice("--wait-ready=".length))) {
          const env = failure("verify", "--wait-ready needs a numeric millisecond value");
          if (json) {
            process.stdout.write(`${JSON.stringify(env)}\n`);
          } else {
            process.stderr.write("--wait-ready needs a numeric millisecond value\n");
          }
          process.exitCode = EXIT_REFUSAL;
          return;
        }
        continue;
      }
      if (arg.startsWith("-")) {
        const env = failure("verify", `unknown option ${arg}`);
        if (json) {
          process.stdout.write(`${JSON.stringify(env)}\n`);
        } else {
          process.stderr.write(`unknown option ${arg}\n`);
        }
        process.exitCode = EXIT_REFUSAL;
        return;
      }
      if (file === undefined) {
        file = arg;
        continue;
      }
      const env = failure("verify", `unexpected argument ${arg}`);
      if (json) {
        process.stdout.write(`${JSON.stringify(env)}\n`);
      } else {
        process.stderr.write(`unexpected argument ${arg}\n`);
      }
      process.exitCode = EXIT_REFUSAL;
      return;
    }

    if (file === undefined) {
      const env = failure("verify", "verify needs a file argument");
      if (json) {
        process.stdout.write(`${JSON.stringify(env)}\n`);
      } else {
        process.stderr.write("verify needs a file argument\n");
      }
      process.exitCode = EXIT_REFUSAL;
      return;
    }

    const outcome = await runVerify({
      file,
      workspaceRoot: process.cwd(),
      remediate,
      json,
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
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--json") {
        continue;
      }
      if (arg === "--root" || arg === "--lang") {
        const value = rest[i + 1];
        if (value === undefined || value.startsWith("--")) {
          const env = failure(command, `${arg} needs a value`);
          if (json) {
            process.stdout.write(`${JSON.stringify(env)}\n`);
          } else {
            process.stderr.write(`${arg} needs a value\n`);
          }
          process.exitCode = EXIT_REFUSAL;
          return;
        }
        if (arg === "--root") {
          root = value;
        } else {
          lang = value;
        }
        i += 1;
        continue;
      }
      const env = failure(command, `unknown option ${arg}`);
      if (json) {
        process.stdout.write(`${JSON.stringify(env)}\n`);
      } else {
        process.stderr.write(`unknown option ${arg}\n`);
      }
      process.exitCode = EXIT_REFUSAL;
      return;
    }
    const outcome =
      command === "warm"
        ? await runWarm({ root, lang, processStartMs: PROCESS_START_MS })
        : command === "status"
          ? await runStatus({ root, lang, processStartMs: PROCESS_START_MS })
          : await runStop({ root, lang, processStartMs: PROCESS_START_MS });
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
      if (arg === "--json") {
        continue;
      }
      if (arg === "--no-wait") {
        noWait = true;
        continue;
      }
      if (arg === "--file" || arg === "--lang" || arg === "--budget" || arg === "--wait-ready") {
        const value = rest[i + 1];
        if (value === undefined || value.startsWith("--")) {
          const env = failure("shape", `${arg} needs a value`);
          if (json) {
            process.stdout.write(`${JSON.stringify(env)}\n`);
          } else {
            process.stderr.write(`${arg} needs a value\n`);
          }
          process.exitCode = EXIT_REFUSAL;
          return;
        }
        if (arg === "--file") {
          file = value;
        } else if (arg === "--lang") {
          lang = value;
        } else if (arg === "--budget") {
          const parsed = Number(value);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            const env = failure("shape", "--budget must be a positive integer");
            if (json) {
              process.stdout.write(`${JSON.stringify(env)}\n`);
            } else {
              process.stderr.write("--budget must be a positive integer\n");
            }
            process.exitCode = EXIT_REFUSAL;
            return;
          }
          budget = parsed;
        } else {
          const parsed = Number(value);
          if (!Number.isInteger(parsed) || parsed < 0) {
            const env = failure("shape", "--wait-ready must be a non-negative integer");
            if (json) {
              process.stdout.write(`${JSON.stringify(env)}\n`);
            } else {
              process.stderr.write("--wait-ready must be a non-negative integer\n");
            }
            process.exitCode = EXIT_REFUSAL;
            return;
          }
          waitReadyMs = parsed;
        }
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        const env = failure("shape", `unknown option ${arg}`);
        if (json) {
          process.stdout.write(`${JSON.stringify(env)}\n`);
        } else {
          process.stderr.write(`unknown option ${arg}\n`);
        }
        process.exitCode = EXIT_REFUSAL;
        return;
      }
      if (typeName === undefined) {
        typeName = arg;
        continue;
      }
      const env = failure("shape", `unexpected argument ${arg}`);
      if (json) {
        process.stdout.write(`${JSON.stringify(env)}\n`);
      } else {
        process.stderr.write(`unexpected argument ${arg}\n`);
      }
      process.exitCode = EXIT_REFUSAL;
      return;
    }
    if (typeName === undefined) {
      const env = failure("shape", "shape needs a type name");
      if (json) {
        process.stdout.write(`${JSON.stringify(env)}\n`);
      } else {
        process.stderr.write("shape needs a type name\n");
      }
      process.exitCode = EXIT_REFUSAL;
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
