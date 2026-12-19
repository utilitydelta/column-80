// `npm run test:unit`, runnable from any shell. The old inline
// `SKIP_LIVE=1 node --test 'test/**/*.test.cjs'` needed a POSIX shell: cmd.exe
// reads `SKIP_LIVE=1` as a command and passes the single quotes through.
// Node expands the globs itself, so no shell is involved here at all.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// NODE_OPTIONS reads a backslash inside quotes as an escape, so a Windows path
// goes in with forward slashes, which Windows accepts.
const hideWindows = fileURLToPath(new URL("./hide-windows.cjs", import.meta.url)).replaceAll("\\", "/");
const nodeOptions = [process.env.NODE_OPTIONS, `--require "${hideWindows}"`].filter(Boolean).join(" ");

const child = spawn(
  process.execPath,
  ["--test", ...process.argv.slice(2), "test/**/*.test.cjs", "test/**/*.test.mjs"],
  { stdio: "inherit", windowsHide: true, env: { ...process.env, SKIP_LIVE: "1", NODE_OPTIONS: nodeOptions } },
);
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
