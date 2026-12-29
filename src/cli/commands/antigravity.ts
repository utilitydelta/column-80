/**
 * `c80 antigravity <install|uninstall>` — installs or removes a native Google
 * Antigravity plugin (`<configDir>/plugins/c80/`) bundling the read-only
 * `c80 mcp` stdio server, a concise `rules/AGENTS.md` pointer, and
 * `skills/c80/SKILL.md`. Keeps Antigravity's terminal sandbox intact on macOS,
 * Linux, and Windows.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { C80_VERSION } from "../version";
import { SKILL_MARKDOWN } from "./skill";
import { EXIT_OK, EXIT_REFUSAL, type CliEnvelope } from "../protocol";

export type AntigravityAction = "install" | "uninstall";

export interface AntigravityOptions {
  action: AntigravityAction;
  dir?: string;
  env?: NodeJS.ProcessEnv;
  processStartMs?: number;
}

export interface AntigravityResult {
  action: AntigravityAction;
  version: string;
  pluginDir: string;
  written?: string[];
  removed?: boolean;
}

export interface AntigravityOutcome {
  exitCode: number;
  envelope: CliEnvelope<AntigravityResult>;
  text: string;
}

const FORWARDED_ENV_VARS = [
  "PATH",
  "C80_ROSLYN_BIN",
  "C80_ROSLYN_DLL",
  "C80_RUNTIME_DIR",
  "C80_IDLE_MS",
] as const;

const PLUGIN_RULES_MARKDOWN = [
  "- On multi-file tasks, unknown filepaths, large files (>500 lines), or cross-file types, prefer the `c80_*` MCP tools (passing absolute `root`) over `Read`/`grep`/`sed`: `c80_find`, `c80_shape`, `c80_outline`, `c80_body`, and `c80_pack`. These run safely without weakening the terminal sandbox.",
  "- On cross-file refactors, name collisions, or struct-field renames (skip trivial 1-file unique-name edits), use `c80_callers` (`usages: true`) or `c80_refs` (check `provenZero` and inactive `#[cfg]`), then run `c80_verify` (`remediate: true`).",
].join("\n") + "\n";

const MCP_SECTION_MARKDOWN = [
  "## Antigravity MCP Tools (Sandbox-Safe)",
  "",
  "Prefer the `c80_*` MCP tools (always pass absolute `root`) so Antigravity keeps the terminal sandbox enabled on macOS, Linux, and Windows:",
  "",
  "- Read-only: `c80_find`, `c80_outline`, `c80_body`, `c80_pack`, `c80_shape`, `c80_callers`, `c80_refs`, `c80_status`, `c80_stats`",
  "- `c80_warm` (`root`, `lang?`) — starts and pre-warms the local `c80d` daemon",
  "- `c80_verify` (`root`, `files`, `remediate?`) — runs project native compiler checks (+ optional LSP remediation)",
  "",
].join("\n");

function buildPluginSkillMarkdown(): string {
  const fmEnd = SKILL_MARKDOWN.indexOf("\n---\n");
  if (fmEnd < 0) {
    return `${MCP_SECTION_MARKDOWN}\n${SKILL_MARKDOWN}`;
  }
  const body = SKILL_MARKDOWN.slice(fmEnd + "\n---\n".length).replace(/^\n+/, "");
  const frontmatter = [
    "---",
    "name: c80",
    "description: Local compiler-backed LSP tooling for zero-filepath discovery, multi-file refactors, large files (>500L), and cross-file types via sandbox-safe c80_* MCP tools (c80_find, c80_shape, c80_outline, c80_body, c80_pack, c80_callers, c80_refs, c80_verify, c80_stats) and the c80 CLI.",
    "---",
    "",
  ].join("\n");
  const titleEnd = body.indexOf("\n\n");
  if (titleEnd < 0) {
    return `${frontmatter}${MCP_SECTION_MARKDOWN}\n${body}`;
  }
  return `${frontmatter}${body.slice(0, titleEnd)}\n\n${MCP_SECTION_MARKDOWN}\n${body.slice(titleEnd + 2)}`;
}

function isInsideDir(baseReal: string, candidateReal: string): boolean {
  const normBase = process.platform === "win32" ? baseReal.toLowerCase() : baseReal;
  const normCand = process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal;
  const rel = path.relative(normBase, normCand);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Walk `relSegments` from `baseReal` refusing ANY symlink along the chain
 * (including intra-config symlinks pointing to `..` or sibling config files),
 * so neither install nor uninstall can delete `~/.gemini/config` or overwrite
 * unrelated global settings.
 */
function assertNoSymlinkChain(baseReal: string, relSegments: readonly string[]): string {
  let current = baseReal;
  for (const seg of relSegments) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      throw new Error(`refusing path traversal segment '..' inside config directory: ${current}`);
    }
    const next = path.join(current, seg);
    if (!isInsideDir(baseReal, next)) {
      throw new Error(`refusing path outside config directory: ${next}`);
    }
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(next);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        current = next;
        continue;
      }
      if (code === "ELOOP") {
        throw new Error(`refusing to access path through symlink loop: ${next}`);
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to follow symlink inside config directory: ${next}`);
    }
    current = next;
  }
  return current;
}

function lstatIfExists(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }
}

function resolveC80EntryPath(): string {
  const sibling = path.join(__dirname, "c80.cjs");
  if (fs.existsSync(sibling)) {
    try {
      return fs.realpathSync(sibling);
    } catch {
      return path.resolve(sibling);
    }
  }
  if (process.argv[1]) {
    try {
      return fs.realpathSync(process.argv[1]);
    } catch {
      return path.resolve(process.argv[1]);
    }
  }
  return path.resolve(sibling);
}

function makeMeta(root: string, started: number, processStartMs?: number) {
  return {
    workspaceRoot: root,
    ...(processStartMs !== undefined ? { coldStartMs: Math.max(0, started - processStartMs) } : {}),
    queryMs: Math.max(0, Date.now() - started),
    warnings: [] as string[],
  };
}

function safeReal(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function runAntigravity(opts: AntigravityOptions): AntigravityOutcome {
  const started = Date.now();
  const env = opts.env ?? process.env;
  const configDir = path.resolve(opts.dir ?? path.join(os.homedir(), ".gemini", "config"));

  if (opts.action === "uninstall") {
    if (!fs.existsSync(configDir)) {
      const pluginDir = path.join(configDir, "plugins", "c80");
      return {
        exitCode: EXIT_OK,
        text: `c80 Antigravity plugin is not installed (${pluginDir})`,
        envelope: {
          ok: true,
          command: "antigravity",
          result: { action: "uninstall", version: C80_VERSION, pluginDir, removed: false },
          meta: makeMeta(configDir, started, opts.processStartMs),
        },
      };
    }
    const baseReal = safeReal(configDir);
    try {
      const pluginDir = assertNoSymlinkChain(baseReal, ["plugins", "c80"]);
      const st = lstatIfExists(pluginDir);
      let removed = false;
      if (st !== undefined) {
        const pluginsReal = fs.realpathSync(path.join(baseReal, "plugins"));
        const targetReal = fs.realpathSync(pluginDir);
        const expected = path.join(pluginsReal, "c80");
        const same =
          process.platform === "win32"
            ? targetReal.toLowerCase() === expected.toLowerCase()
            : targetReal === expected;
        if (!same) {
          throw new Error(`refusing to remove unexpected directory: ${targetReal}`);
        }
        fs.rmSync(targetReal, { recursive: true, force: true });
        removed = true;
      }
      return {
        exitCode: EXIT_OK,
        text: removed ? `removed ${pluginDir}` : `c80 Antigravity plugin is not installed (${pluginDir})`,
        envelope: {
          ok: true,
          command: "antigravity",
          result: { action: "uninstall", version: C80_VERSION, pluginDir, removed },
          meta: makeMeta(baseReal, started, opts.processStartMs),
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        exitCode: EXIT_REFUSAL,
        text: msg,
        envelope: {
          ok: false,
          command: "antigravity",
          error: { code: "usage", message: msg },
          meta: makeMeta(baseReal, started, opts.processStartMs),
        },
      };
    }
  }

  // Install mode: ensure configDir exists without following an escaping symlink.
  try {
    if (fs.existsSync(configDir)) {
      const st = fs.statSync(configDir);
      if (!st.isDirectory()) {
        throw new Error(`Antigravity config path is not a directory: ${configDir}`);
      }
    } else {
      fs.mkdirSync(configDir, { recursive: true });
    }
    const baseReal = fs.realpathSync(configDir);

    const filesToCheck: Array<{ segs: readonly string[]; mode: number }> = [
      { segs: ["plugins", "c80", "plugin.json"], mode: 0o644 },
      { segs: ["plugins", "c80", "mcp_config.json"], mode: 0o600 },
      { segs: ["plugins", "c80", "rules", "AGENTS.md"], mode: 0o644 },
      { segs: ["plugins", "c80", "skills", "c80", "SKILL.md"], mode: 0o644 },
    ];
    const pluginDir = assertNoSymlinkChain(baseReal, ["plugins", "c80"]);
    const resolvedTargets = filesToCheck.map((entry) => ({
      dest: assertNoSymlinkChain(baseReal, entry.segs),
      mode: entry.mode,
    }));

    const entryPath = resolveC80EntryPath();
    const forwardedEnv: Record<string, string> = {};
    for (const key of FORWARDED_ENV_VARS) {
      const raw = key === "PATH" ? (env.PATH ?? env.Path) : env[key];
      if (typeof raw === "string" && raw.length > 0) {
        forwardedEnv[key] = raw;
      }
    }
    const mcpServer: Record<string, unknown> = {
      command: process.execPath,
      args: [entryPath, "mcp"],
      ...(Object.keys(forwardedEnv).length > 0 ? { env: forwardedEnv } : {}),
    };

    const pluginManifest = {
      name: "c80",
      version: C80_VERSION,
      description:
        "Offline local LSP MCP server and skill for coding agents (Rust, Go, TypeScript/JS, Python, C#).",
      author: "UtilityDelta",
      homepage: "https://column80.dev",
      repository: "https://github.com/utilitydelta/column-80",
    };

    const mcpConfig = {
      mcpServers: {
        c80: mcpServer,
      },
    };

    const contents = [
      `${JSON.stringify(pluginManifest, null, 2)}\n`,
      `${JSON.stringify(mcpConfig, null, 2)}\n`,
      PLUGIN_RULES_MARKDOWN,
      buildPluginSkillMarkdown(),
    ];

    const written: string[] = [];
    for (let i = 0; i < resolvedTargets.length; i++) {
      const { dest, mode } = resolvedTargets[i];
      const parent = path.dirname(dest);
      fs.mkdirSync(parent, { recursive: true });
      const parentReal = fs.realpathSync(parent);
      const pluginReal = fs.realpathSync(pluginDir);
      const insidePlugin =
        parentReal === pluginReal ||
        isInsideDir(pluginReal, parentReal);
      if (!insidePlugin) {
        throw new Error(`refusing to write outside Antigravity plugin directory: ${dest}`);
      }
      const existingLeaf = lstatIfExists(dest);
      if (existingLeaf?.isSymbolicLink()) {
        throw new Error(`refusing to overwrite symlink: ${dest}`);
      }
      fs.writeFileSync(dest, contents[i], { encoding: "utf8", mode });
      if (process.platform !== "win32") {
        fs.chmodSync(dest, mode);
      }
      written.push(dest);
    }

    return {
      exitCode: EXIT_OK,
      text: [
        `installed c80 Antigravity plugin (${C80_VERSION}) at ${pluginDir}`,
        ...written.map((p) => `  ${p}`),
        "",
        "Restart Antigravity (or run `agy plugin list`) to load the sandbox-safe c80_* MCP tools.",
      ].join("\n"),
      envelope: {
        ok: true,
        command: "antigravity",
        result: { action: "install", version: C80_VERSION, pluginDir, written },
        meta: makeMeta(baseReal, started, opts.processStartMs),
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      exitCode: EXIT_REFUSAL,
      text: msg,
      envelope: {
        ok: false,
        command: "antigravity",
        error: { code: "usage", message: msg },
        meta: makeMeta(safeReal(configDir), started, opts.processStartMs),
      },
    };
  }
}
