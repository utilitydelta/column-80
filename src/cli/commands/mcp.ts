/**
 * `c80 mcp` — zero-dependency stdio JSON-RPC 2.0 MCP server exposing strictly
 * read-only semantic navigation tools so sandboxed coding agents (such as
 * Google Antigravity on macOS Seatbelt, Linux namespaces, and Windows
 * AppContainer) can use the warm local `c80d` daemon without weakening their
 * terminal sandbox.
 *
 * Wire invariant: stdout carries ONLY single-line JSON-RPC 2.0 messages.
 */
import * as path from "path";
import * as readline from "readline";
import { runFind } from "./find";
import { runOutline } from "./outline";
import { runBody } from "./body";
import { runPack } from "./pack";
import { runShape } from "./shape";
import { runCallers } from "./callers";
import { runRefs } from "./refs";
import { runVerify } from "./verify";
import { runWarm, runStatus } from "./daemon";
import { runStats, tryRecordStat } from "./stats";
import { DEFAULT_FIND_BUDGET, DEFAULT_FIND_MAX_RESULTS } from "../findCore";
import { DEFAULT_OUTLINE_BUDGET, DEFAULT_OUTLINE_DEPTH } from "../outlineCore";
import { DEFAULT_BODY_BUDGET, DEFAULT_BODY_MAX_LINES } from "../bodyCore";
import {
  DEFAULT_PACK_BUDGET,
  DEFAULT_PACK_MAX_CALLERS,
  DEFAULT_PACK_MAX_LINES,
  DEFAULT_PACK_MAX_TYPES,
} from "../packCore";
import { DEFAULT_SHAPE_BUDGET } from "../shapeCore";
import { DEFAULT_CALLERS_BUDGET, DEFAULT_MAX_CALLERS } from "../callersCore";
import { DEFAULT_REFS_BUDGET, DEFAULT_REFS_CONTEXT, DEFAULT_REFS_MAX } from "../refsCore";
import { canonicalRoot } from "../paths";
import {
  normalizeActorFilter,
  RECORDED_COMMANDS,
  resolveActorId,
  sanitizeTarget,
  SHELL_CAP_BYTES,
  type StatEventInput,
} from "../statsCore";
import { C80_VERSION } from "../version";
import { EXIT_OK, type CliCommand, type CliEnvelope } from "../protocol";

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
const DEFAULT_WAIT_READY_MS = 45_000;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const WARM_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const VERIFY_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

const ROOT_PROP = {
  type: "string",
  description: "Absolute path to the repository or workspace root.",
};

const LANG_PROP = {
  type: "string",
  description: "Optional language alias: rs, ts, js, go, py, cs.",
};

const ACTOR_PROP = {
  type: "string",
  description: "Optional actor label recorded in c80 stats.",
};

const BUDGET_PROP = {
  type: "integer",
  minimum: 0,
  description: "Output token budget (0 = unlimited).",
};

const MCP_TOOLS: readonly McpToolDef[] = [
  {
    name: "c80_find",
    description: "Zero-filepath workspace symbol discovery across Rust, Go, TypeScript/JS, Python, and C#.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        queries: { type: "array", items: { type: "string" }, minItems: 1, description: "Symbol names to find." },
        lang: LANG_PROP,
        kind: { type: "string", description: "Optional comma-separated symbol kinds." },
        file: { type: "string", description: "Optional path or substring filter." },
        maxResults: { type: "integer", minimum: 1 },
        budget: BUDGET_PROP,
        actor: ACTOR_PROP,
      },
      required: ["root", "queries"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "c80_outline",
    description: "File or directory structural skeleton with line spans, signatures, and doc summaries.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        targets: { type: "array", items: { type: "string" }, minItems: 1, description: "File or directory paths." },
        all: { type: "boolean", description: "Include non-exported symbols." },
        exported: { type: "boolean", description: "Only exported symbols." },
        noDoc: { type: "boolean", description: "Omit doc summaries." },
        depth: { type: "integer", minimum: 1 },
        match: { type: "string", description: "Case-insensitive regex filter." },
        kind: { type: "string", description: "Optional comma-separated symbol kinds." },
        budget: BUDGET_PROP,
        actor: ACTOR_PROP,
      },
      required: ["root", "targets"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "c80_body",
    description: "Extract exact line-numbered source spans for symbols (<file>::<sym>, <file>:<line>, or bare symbol).",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        targets: { type: "array", items: { type: "string" }, minItems: 1 },
        lang: LANG_PROP,
        noDoc: { type: "boolean" },
        maxLines: { type: "integer", minimum: 1 },
        context: { type: "integer", minimum: 0, maximum: 20 },
        budget: BUDGET_PROP,
        raw: { type: "boolean" },
        withImports: { type: "boolean" },
        actor: ACTOR_PROP,
      },
      required: ["root", "targets"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "c80_pack",
    description: "One-shot budgeted working set: body, optional imports, mined type shapes, reach callees, and callers.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        target: { type: "string", description: "Target symbol (<file>::<sym> or <file>:<line>)." },
        budget: BUDGET_PROP,
        maxTypes: { type: "integer", minimum: 0 },
        maxLines: { type: "integer", minimum: 1 },
        maxCallers: { type: "integer", minimum: 0 },
        context: { type: "integer", minimum: 0, maximum: 20 },
        withImports: { type: "boolean" },
        noShapes: { type: "boolean" },
        noReach: { type: "boolean" },
        noCallers: { type: "boolean" },
        noTests: { type: "boolean" },
        usages: { type: "boolean" },
        actor: ACTOR_PROP,
      },
      required: ["root", "target"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "c80_shape",
    description: "Bounded cross-file type shapes with fields, methods, transitive nested types, and imports.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        types: { type: "array", items: { type: "string" }, minItems: 1 },
        file: { type: "string", description: "Optional anchor file or directory." },
        lang: LANG_PROP,
        noDoc: { type: "boolean" },
        budget: BUDGET_PROP,
        actor: ACTOR_PROP,
      },
      required: ["root", "types"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "c80_callers",
    description: "Call hierarchy, blast count, optional verbatim usage windows, and optional callee reach.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        targets: { type: "array", items: { type: "string" }, minItems: 1 },
        lang: LANG_PROP,
        noTests: { type: "boolean" },
        usages: { type: "boolean" },
        context: { type: "integer", minimum: 0, maximum: 20 },
        reach: { type: "boolean" },
        maxCallers: { type: "integer", minimum: 0 },
        budget: BUDGET_PROP,
        actor: ACTOR_PROP,
      },
      required: ["root", "targets"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "c80_refs",
    description: "Workspace references to fields, enum variants, constants, types, and callables with verbatim windows.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        targets: { type: "array", items: { type: "string" }, minItems: 1 },
        lang: LANG_PROP,
        noTests: { type: "boolean" },
        noDef: { type: "boolean" },
        context: { type: "integer", minimum: 0, maximum: 20 },
        maxRefs: { type: "integer", minimum: 1 },
        budget: BUDGET_PROP,
        actor: ACTOR_PROP,
      },
      required: ["root", "targets"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "c80_verify",
    description: "Run native compiler checks (and optional LSP remediation) on one or more files.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        files: { type: "array", items: { type: "string" }, minItems: 1 },
        remediate: { type: "boolean" },
        actor: ACTOR_PROP,
      },
      required: ["root", "files"],
      additionalProperties: false,
    },
    annotations: VERIFY_ANNOTATIONS,
  },
  {
    name: "c80_warm",
    description: "Start and pre-warm the local c80d daemon for a workspace root.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        lang: LANG_PROP,
        actor: ACTOR_PROP,
      },
      required: ["root"],
      additionalProperties: false,
    },
    annotations: WARM_ANNOTATIONS,
  },
  {
    name: "c80_status",
    description: "Inspect c80d status for a workspace root without spawning a daemon.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
      },
      required: ["root"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "c80_stats",
    description: "Read in-memory c80d usage stats for a workspace root without resetting or spawning.",
    inputSchema: {
      type: "object",
      properties: {
        root: ROOT_PROP,
        actor: ACTOR_PROP,
        since: { type: "string" },
        recent: { type: "integer", minimum: 1 },
      },
      required: ["root"],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
}

class InvalidParamsError extends Error {}

const TOOL_ALLOWED_KEYS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  MCP_TOOLS.map((tool) => {
    const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
    return [tool.name, new Set(Object.keys(props))];
  }),
);

let stdoutBroken = false;

function writeJsonRpc(payload: Record<string, unknown>): void {
  if (stdoutBroken) {
    return;
  }
  try {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  } catch {
    stdoutBroken = true;
  }
}

function writeResult(id: unknown, result: unknown): void {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function writeError(id: unknown, code: number, message: string): void {
  writeJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

function textResult(text: string, isError: boolean): ToolCallResult {
  return { content: [{ type: "text", text }], isError };
}

function asObject(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

function requireNonEmptyString(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`usage: ${key} is required and must be a non-empty string`);
  }
  return val;
}

function requireAbsoluteRoot(args: Record<string, unknown>): string {
  const val = requireNonEmptyString(args, "root");
  if (!path.isAbsolute(val)) {
    throw new Error("usage: root must be an absolute path");
  }
  return val;
}

function optionalActor(args: Record<string, unknown>): string | undefined {
  const raw = optionalString(args, "actor");
  if (raw === undefined) {
    return undefined;
  }
  const normalized = normalizeActorFilter(raw);
  return normalized !== undefined && normalized.length > 0 ? normalized : undefined;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string") {
    throw new Error(`usage: ${key} must be a string`);
  }
  return val;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "boolean") {
    throw new Error(`usage: ${key} must be a boolean`);
  }
  return val;
}

function optionalInt(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max?: number,
): number | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || (max !== undefined && val > max)) {
    const range = max !== undefined ? `[${min}, ${max}]` : `>= ${min}`;
    throw new Error(`usage: ${key} must be an integer ${range}`);
  }
  return val;
}

function requireStringArray(args: Record<string, unknown>, key: string): string[] {
  const val = args[key];
  if (!Array.isArray(val) || val.length === 0 || val.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new Error(`usage: ${key} is required and must be a non-empty array of strings`);
  }
  return val as string[];
}

async function recordMcpOutcome(
  command: CliCommand,
  outcome: { exitCode: number; envelope: CliEnvelope<unknown>; text: string },
  info: { target?: string; batchCount: number; actor?: string },
): Promise<ToolCallResult> {
  if (RECORDED_COMMANDS.has(command)) {
    const resolvedActor = info.actor ?? resolveActorId(process.env);
    const actor = resolvedActor === "local" && info.actor === undefined ? "mcp" : resolvedActor;
    const outBytes = Buffer.byteLength(outcome.text, "utf8");
    const target = sanitizeTarget(info.target);
    const errorCode = outcome.envelope.error?.code;
    const event: StatEventInput = {
      ts: Date.now(),
      actor,
      command,
      ...(outcome.envelope.meta.languageId !== undefined ? { languageId: outcome.envelope.meta.languageId } : {}),
      ...(target !== undefined ? { target } : {}),
      ok: outcome.envelope.ok,
      exitCode: outcome.exitCode,
      ...(errorCode !== undefined ? { errorCode } : {}),
      queryMs: outcome.envelope.meta.queryMs,
      outBytes,
      batchCount: info.batchCount,
      truncated: false,
      shellCapExceeded: outBytes > SHELL_CAP_BYTES,
    };
    await tryRecordStat(outcome.envelope.meta.workspaceRoot, event);
  }
  return textResult(outcome.text, !outcome.envelope.ok);
}

async function callTool(name: string, rawArgs: unknown): Promise<ToolCallResult> {
  const allowedKeys = TOOL_ALLOWED_KEYS.get(name);
  if (allowedKeys === undefined) {
    throw new InvalidParamsError(`unknown tool: ${name}`);
  }
  if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
    return textResult("usage: arguments must be an object", true);
  }
  const args = asObject(rawArgs);
  try {
    const unknownKeys = Object.keys(args).filter((k) => !allowedKeys.has(k)).sort();
    if (unknownKeys.length > 0) {
      throw new Error(`usage: unknown argument(s) for ${name}: ${unknownKeys.join(", ")}`);
    }
    switch (name) {
      case "c80_find": {
        const root = requireAbsoluteRoot(args);
        const queries = requireStringArray(args, "queries");
        const lang = optionalString(args, "lang");
        const kind = optionalString(args, "kind");
        const file = optionalString(args, "file");
        const maxResults = optionalInt(args, "maxResults", 1) ?? DEFAULT_FIND_MAX_RESULTS;
        const budget = optionalInt(args, "budget", 0) ?? DEFAULT_FIND_BUDGET;
        const actor = optionalActor(args);
        const outcome = await runFind({
          queries,
          root,
          maxResults,
          budget,
          waitReadyMs: DEFAULT_WAIT_READY_MS,
          noWait: false,
          ...(lang !== undefined ? { lang } : {}),
          ...(kind !== undefined ? { kind } : {}),
          ...(file !== undefined ? { file } : {}),
        });
        return await recordMcpOutcome("find", outcome, {
          target: queries.join(","),
          batchCount: queries.length,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_outline": {
        const root = requireAbsoluteRoot(args);
        const targets = requireStringArray(args, "targets");
        const all = optionalBoolean(args, "all");
        const exported = optionalBoolean(args, "exported");
        if (all === true && exported === true) {
          throw new Error("usage: all and exported cannot both be true");
        }
        const exportedOnly = all === true ? false : exported === true;
        const exportedSpecified = all === true || exported === true;
        const noDoc = optionalBoolean(args, "noDoc");
        const depth = optionalInt(args, "depth", 1);
        const budget = optionalInt(args, "budget", 0);
        const match = optionalString(args, "match");
        const kind = optionalString(args, "kind");
        const actor = optionalActor(args);
        const outcome = await runOutline({
          files: targets,
          exportedOnly,
          exportedSpecified,
          depth: depth ?? DEFAULT_OUTLINE_DEPTH,
          depthSpecified: depth !== undefined,
          budget: budget ?? DEFAULT_OUTLINE_BUDGET,
          budgetSpecified: budget !== undefined,
          root,
          waitReadyMs: DEFAULT_WAIT_READY_MS,
          noWait: false,
          ...(noDoc !== undefined ? { noDoc } : {}),
          ...(match !== undefined ? { match } : {}),
          ...(kind !== undefined ? { kind } : {}),
        });
        return await recordMcpOutcome("outline", outcome, {
          target: targets.join(","),
          batchCount: targets.length,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_body": {
        const root = requireAbsoluteRoot(args);
        const targets = requireStringArray(args, "targets");
        const lang = optionalString(args, "lang");
        const noDoc = optionalBoolean(args, "noDoc") ?? false;
        const maxLines = optionalInt(args, "maxLines", 1) ?? DEFAULT_BODY_MAX_LINES;
        const context = optionalInt(args, "context", 0, 20);
        const budget = optionalInt(args, "budget", 0) ?? DEFAULT_BODY_BUDGET;
        const raw = optionalBoolean(args, "raw");
        const withImports = optionalBoolean(args, "withImports");
        const actor = optionalActor(args);
        const outcome = await runBody({
          targets,
          noDoc,
          maxLines,
          budget,
          root,
          waitReadyMs: DEFAULT_WAIT_READY_MS,
          noWait: false,
          ...(lang !== undefined ? { lang } : {}),
          ...(context !== undefined ? { context } : {}),
          ...(raw !== undefined ? { raw } : {}),
          ...(withImports !== undefined ? { withImports } : {}),
        });
        return await recordMcpOutcome("body", outcome, {
          target: targets.join(","),
          batchCount: targets.length,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_pack": {
        const root = requireAbsoluteRoot(args);
        const target = requireNonEmptyString(args, "target");
        const budget = optionalInt(args, "budget", 0) ?? DEFAULT_PACK_BUDGET;
        const maxTypes = optionalInt(args, "maxTypes", 0) ?? DEFAULT_PACK_MAX_TYPES;
        const maxLines = optionalInt(args, "maxLines", 1) ?? DEFAULT_PACK_MAX_LINES;
        const maxCallers = optionalInt(args, "maxCallers", 0) ?? DEFAULT_PACK_MAX_CALLERS;
        const context = optionalInt(args, "context", 0, 20);
        const withImports = optionalBoolean(args, "withImports");
        const noShapes = optionalBoolean(args, "noShapes") ?? false;
        const noReach = optionalBoolean(args, "noReach") ?? false;
        const noCallers = optionalBoolean(args, "noCallers") ?? false;
        const noTests = optionalBoolean(args, "noTests");
        const usages = optionalBoolean(args, "usages") ?? false;
        const actor = optionalActor(args);
        const outcome = await runPack({
          target,
          budget,
          maxTypes,
          maxLines,
          maxCallers,
          noShapes,
          noReach,
          noCallers,
          usages,
          root,
          waitReadyMs: DEFAULT_WAIT_READY_MS,
          noWait: false,
          ...(context !== undefined ? { context } : {}),
          ...(withImports !== undefined ? { withImports } : {}),
          ...(noTests !== undefined ? { noTests } : {}),
        });
        return await recordMcpOutcome("pack", outcome, {
          target,
          batchCount: 1,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_shape": {
        const root = requireAbsoluteRoot(args);
        const types = requireStringArray(args, "types");
        const file = optionalString(args, "file");
        const lang = optionalString(args, "lang");
        const noDoc = optionalBoolean(args, "noDoc");
        const budget = optionalInt(args, "budget", 0);
        const actor = optionalActor(args);
        const outcome = await runShape({
          typeNames: types,
          budget: budget ?? DEFAULT_SHAPE_BUDGET,
          budgetSpecified: budget !== undefined,
          root,
          waitReadyMs: DEFAULT_WAIT_READY_MS,
          noWait: false,
          ...(file !== undefined ? { file } : {}),
          ...(lang !== undefined ? { lang } : {}),
          ...(noDoc !== undefined ? { noDoc } : {}),
        });
        return await recordMcpOutcome("shape", outcome, {
          target: types.join(","),
          batchCount: types.length,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_callers": {
        const root = requireAbsoluteRoot(args);
        const targets = requireStringArray(args, "targets");
        const lang = optionalString(args, "lang");
        const noTests = optionalBoolean(args, "noTests");
        const usages = optionalBoolean(args, "usages") ?? false;
        const context = optionalInt(args, "context", 0, 20);
        const reach = optionalBoolean(args, "reach") ?? false;
        const maxCallers = optionalInt(args, "maxCallers", 0) ?? DEFAULT_MAX_CALLERS;
        const budget = optionalInt(args, "budget", 0);
        const actor = optionalActor(args);
        const outcome = await runCallers({
          targets,
          usages,
          reach,
          maxCallers,
          budget: budget ?? DEFAULT_CALLERS_BUDGET,
          budgetSpecified: budget !== undefined,
          root,
          waitReadyMs: DEFAULT_WAIT_READY_MS,
          noWait: false,
          ...(lang !== undefined ? { lang } : {}),
          ...(noTests !== undefined ? { noTests } : {}),
          ...(context !== undefined ? { context } : {}),
        });
        return await recordMcpOutcome("callers", outcome, {
          target: targets.join(","),
          batchCount: targets.length,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_refs": {
        const root = requireAbsoluteRoot(args);
        const targets = requireStringArray(args, "targets");
        const lang = optionalString(args, "lang");
        const noTests = optionalBoolean(args, "noTests") ?? false;
        const noDef = optionalBoolean(args, "noDef");
        const context = optionalInt(args, "context", 0, 20) ?? DEFAULT_REFS_CONTEXT;
        const maxRefs = optionalInt(args, "maxRefs", 1) ?? DEFAULT_REFS_MAX;
        const budget = optionalInt(args, "budget", 0) ?? DEFAULT_REFS_BUDGET;
        const actor = optionalActor(args);
        const outcome = await runRefs({
          targets,
          noTests,
          context,
          maxRefs,
          budget,
          root,
          waitReadyMs: DEFAULT_WAIT_READY_MS,
          noWait: false,
          ...(lang !== undefined ? { lang } : {}),
          ...(noDef !== undefined ? { noDef } : {}),
        });
        return await recordMcpOutcome("refs", outcome, {
          target: targets.join(","),
          batchCount: targets.length,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_verify": {
        const root = requireAbsoluteRoot(args);
        const files = requireStringArray(args, "files");
        const remediate = optionalBoolean(args, "remediate") ?? false;
        const actor = optionalActor(args);
        const outcome = await runVerify({
          file: files[0],
          files,
          workspaceRoot: canonicalRoot(root),
          root,
          remediate,
          json: false,
          waitReadyMs: DEFAULT_WAIT_READY_MS,
          noWait: false,
        });
        return await recordMcpOutcome("verify", outcome, {
          target: files.join(","),
          batchCount: files.length,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_warm": {
        const root = requireAbsoluteRoot(args);
        const lang = optionalString(args, "lang");
        const actor = optionalActor(args);
        const outcome = await runWarm({ root, ...(lang !== undefined ? { lang } : {}) });
        return await recordMcpOutcome("warm", outcome, {
          target: lang ?? root,
          batchCount: 1,
          ...(actor !== undefined ? { actor } : {}),
        });
      }
      case "c80_status": {
        const root = requireAbsoluteRoot(args);
        const outcome = await runStatus({ root });
        return textResult(outcome.text, !outcome.envelope.ok);
      }
      case "c80_stats": {
        const root = requireAbsoluteRoot(args);
        const actor = optionalActor(args);
        const since = optionalString(args, "since");
        const recent = optionalInt(args, "recent", 1);
        const outcome = await runStats({
          root,
          reset: false,
          ...(actor !== undefined ? { actor } : {}),
          ...(since !== undefined ? { since } : {}),
          ...(recent !== undefined ? { recent } : {}),
        });
        return textResult(outcome.text, !outcome.envelope.ok);
      }
      default:
        throw new InvalidParamsError(`unknown tool: ${name}`);
    }
  } catch (err) {
    if (err instanceof InvalidParamsError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    return textResult(message, true);
  }
}

async function handleRequest(msg: JsonRpcRequest): Promise<void> {
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  if (msg.jsonrpc !== "2.0") {
    if (hasId) {
      writeError(msg.id, -32600, "invalid request: jsonrpc must be '2.0'");
    }
    return;
  }
  const method = typeof msg.method === "string" ? msg.method : undefined;
  if (method === undefined) {
    if (hasId) {
      writeError(msg.id, -32600, "invalid request: missing method");
    }
    return;
  }
  // Notifications carry no id and expect no reply.
  if (!hasId) {
    return;
  }

  const params = asObject(msg.params);
  try {
    switch (method) {
      case "initialize": {
        const requested =
          typeof params.protocolVersion === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(params.protocolVersion)
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        writeResult(msg.id, {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { name: "c80", version: C80_VERSION },
        });
        return;
      }
      case "ping":
        writeResult(msg.id, {});
        return;
      case "resources/list":
        writeResult(msg.id, { resources: [] });
        return;
      case "prompts/list":
        writeResult(msg.id, { prompts: [] });
        return;
      case "tools/list":
        writeResult(msg.id, { tools: MCP_TOOLS });
        return;
      case "tools/call": {
        const toolName = typeof params.name === "string" ? params.name : "";
        if (toolName.length === 0) {
          writeError(msg.id, -32602, "invalid params: tool name is required");
          return;
        }
        const result = await callTool(toolName, params.arguments);
        writeResult(msg.id, result);
        return;
      }
      default:
        writeError(msg.id, -32601, `method not found: ${method}`);
        return;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof InvalidParamsError) {
      writeError(msg.id, -32602, message);
      return;
    }
    writeError(msg.id, -32603, message);
  }
}

export async function runMcpServer(): Promise<number> {
  process.stdout.on("error", () => {
    stdoutBroken = true;
  });
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Serialize requests so stdout writes never interleave and async tool calls
  // finish cleanly before EOF exits the process.
  let chain: Promise<void> = Promise.resolve();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    chain = chain
      .then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeError(null, -32700, "parse error");
          return;
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          writeError(null, -32600, "invalid request");
          return;
        }
        await handleRequest(parsed as JsonRpcRequest);
      })
      .catch(() => {
        stdoutBroken = true;
      });
  });

  await new Promise<void>((resolve) => {
    rl.once("close", resolve);
  });
  await chain;
  return EXIT_OK;
}
