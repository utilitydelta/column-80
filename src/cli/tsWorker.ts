/**
 * The `worker_threads` host for `TsLsExtractor`.
 *
 * The TypeScript Language Service is synchronous: a program build blocks the
 * thread that runs it. In `c80d` that thread is the event loop serving every
 * other language, so TS work is isolated here. The daemon talks to this worker
 * through a tiny request/response protocol; nothing else runs in the worker.
 *
 * Solution-style `tsconfig.json` (`files: []` + `references`) is expanded to
 * its referenced projects, because the Language Service built from the shell
 * alone loads zero files.
 */
import * as fs from "fs";
import * as path from "path";
import { parentPort } from "worker_threads";
import { TsLsExtractor } from "../core/tsLsExtractor";
import type { QualifyEdit, SourceCursor } from "../core/extraction";
import { shapeWithExtractor } from "./shapeCore";
import type { ShapeOutcomeData, ShapeParams } from "./shapeCore";
import { remediateWithExtractor } from "./remediateCore";
import type { RemediateParams, RemediateReply } from "./remediateCore";

interface WorkerRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface WorkerReply {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { message: string };
}

/** Every project root the TS work should cover. A normal tsconfig is its own
 *  root; a solution shell contributes its referenced projects (recursively),
 *  never itself. */
function projectRootsFor(projectRoot: string, seen = new Set<string>()): string[] {
  const root = path.resolve(projectRoot);
  if (seen.has(root)) {
    return [];
  }
  seen.add(root);
  const configPath = path.join(root, "tsconfig.json");
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch {
    return [root];
  }
  // tsconfig allows comments/trailing commas; strip the common cases rather
  // than refusing a legitimate solution file. A parse failure keeps the root.
  const stripped = raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1")
    .replace(/,\s*([}\]])/g, "$1");
  let parsed: { files?: unknown; references?: Array<{ path?: unknown }> };
  try {
    parsed = JSON.parse(stripped) as typeof parsed;
  } catch {
    return [root];
  }
  const refs = Array.isArray(parsed.references) ? parsed.references : [];
  const hasOwnFiles = Array.isArray(parsed.files) && parsed.files.length > 0;
  const out: string[] = hasOwnFiles || refs.length === 0 ? [root] : [];
  for (const ref of refs) {
    if (typeof ref.path !== "string") {
      continue;
    }
    const abs = path.resolve(root, ref.path);
    const dir = fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? abs : path.dirname(abs);
    out.push(...projectRootsFor(dir, seen));
  }
  return out;
}

/** One or more Language Services, queried in order. A file is opened in every
 *  service (the overlay keyed by path is inert where the file is not part of
 *  the program), and a lookup returns the first real answer. */
class TsHost {
  private readonly entries: TsLsExtractor[] = [];
  readonly roots: string[] = [];

  async start(projectRoot: string): Promise<void> {
    const roots = projectRootsFor(projectRoot);
    const failures: string[] = [];
    for (const root of roots) {
      try {
        this.entries.push(await TsLsExtractor.start({ projectRoot: root }));
        this.roots.push(root);
      } catch (err) {
        failures.push(`${root}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (this.entries.length === 0) {
      throw new Error(`no TypeScript project could be started (${failures.join("; ") || "no tsconfig"})`);
    }
  }

  ensureOpen(uri: string, text?: string): void {
    for (const entry of this.entries) {
      entry.ensureOpen(uri, text);
    }
  }

  applyEdit(uri: string, text: string): void {
    for (const entry of this.entries) {
      entry.applyEdit(uri, text);
    }
  }

  closeDocument(uri: string): void {
    for (const entry of this.entries) {
      entry.closeDocument(uri);
    }
  }

  invalidateDiskVersions(): void {
    for (const entry of this.entries) {
      entry.invalidateDiskVersions();
    }
  }

  trackedUris(): string[] {
    return [...new Set(this.entries.flatMap((entry) => entry.trackedUris()))];
  }

  async documentSymbols(uri: string): Promise<unknown> {
    for (const entry of this.entries) {
      const symbols = await entry.documentSymbols(uri);
      if (symbols !== undefined && symbols !== null && !(Array.isArray(symbols) && symbols.length === 0)) {
        return symbols;
      }
    }
    return null;
  }

  async resolveType(name: string): Promise<SourceCursor | undefined> {
    for (const entry of this.entries) {
      const cursor = await entry.resolveTypeCursorByName(name);
      if (cursor !== undefined) {
        return cursor;
      }
    }
    return undefined;
  }

  async shape(params: ShapeParams): Promise<ShapeOutcomeData> {
    const effectiveLang = params.languageId ?? "typescript";
    for (let i = 0; i < this.entries.length; i++) {
      const outcome = await shapeWithExtractor(this.entries[i], effectiveLang, {
        ...params,
        projectRoot: this.roots[i] ?? params.projectRoot,
      });
      if (outcome.status !== "not-found") {
        return outcome;
      }
    }
    return { status: "not-found" };
  }

  async remediate(params: RemediateParams): Promise<RemediateReply> {
    let payload: string | undefined;
    let qualifyEdit: QualifyEdit | undefined;
    for (const entry of this.entries) {
      const reply = await remediateWithExtractor(entry, "typescript", params);
      if (payload === undefined && reply.payload !== undefined) {
        payload = reply.payload;
      }
      if (qualifyEdit === undefined && reply.qualifyEdit !== undefined) {
        qualifyEdit = reply.qualifyEdit;
      }
      if (payload !== undefined && (!params.wantQualify || qualifyEdit !== undefined)) {
        break;
      }
    }
    return {
      ...(payload !== undefined ? { payload } : {}),
      ...(qualifyEdit !== undefined ? { qualifyEdit } : {}),
    };
  }

  async qualifyImport(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    for (const entry of this.entries) {
      const edit = await entry.qualifyImport(cursor);
      if (edit !== undefined) {
        return edit;
      }
    }
    return undefined;
  }

  dispose(): void {
    for (const entry of this.entries) {
      entry.dispose();
    }
    this.entries.length = 0;
  }
}

const host = new TsHost();
let started = false;

function reply(message: WorkerReply): void {
  parentPort?.postMessage(message);
}

parentPort?.on("message", (message: WorkerRequest) => {
  void (async () => {
    try {
      const params = message.params ?? {};
      switch (message.method) {
        case "start": {
          const projectRoot = String(params.projectRoot ?? "");
          await host.start(projectRoot);
          started = true;
          reply({ id: message.id, ok: true, result: { roots: host.roots } });
          return;
        }
        case "ensureOpen":
          if (!started) throw new Error("ts worker is not started");
          host.ensureOpen(String(params.uri), typeof params.text === "string" ? params.text : undefined);
          reply({ id: message.id, ok: true, result: null });
          return;
        case "applyEdit":
          if (!started) throw new Error("ts worker is not started");
          host.applyEdit(String(params.uri), String(params.text ?? ""));
          reply({ id: message.id, ok: true, result: null });
          return;
        case "closeDocument":
          if (started) host.closeDocument(String(params.uri));
          reply({ id: message.id, ok: true, result: null });
          return;
        case "invalidateDiskVersions":
          if (started) host.invalidateDiskVersions();
          reply({ id: message.id, ok: true, result: null });
          return;
        case "trackedUris":
          reply({ id: message.id, ok: true, result: started ? host.trackedUris() : [] });
          return;
        case "documentSymbols":
          if (!started) throw new Error("ts worker is not started");
          reply({ id: message.id, ok: true, result: await host.documentSymbols(String(params.uri)) });
          return;
        case "resolveType": {
          if (!started) throw new Error("ts worker is not started");
          const cursor = await host.resolveType(String(params.name));
          reply({
            id: message.id,
            ok: true,
            result:
              cursor === undefined
                ? null
                : { uri: cursor.uri, line: cursor.line, character: cursor.character },
          });
          return;
        }
        case "shape": {
          if (!started) throw new Error("ts worker is not started");
          const result = await host.shape({
            typeName: String(params.typeName ?? ""),
            budget: typeof params.budget === "number" ? params.budget : 600,
            ...(typeof params.languageId === "string" ? { languageId: params.languageId } : {}),
            ...(typeof params.targetFile === "string" ? { targetFile: params.targetFile } : {}),
            ...(typeof params.projectRoot === "string" ? { projectRoot: params.projectRoot } : {}),
          });
          reply({ id: message.id, ok: true, result });
          return;
        }
        case "remediate": {
          if (!started) throw new Error("ts worker is not started");
          const result = await host.remediate(params as unknown as RemediateParams);
          reply({ id: message.id, ok: true, result });
          return;
        }
        case "qualifyImport": {
          if (!started) throw new Error("ts worker is not started");
          const edit = await host.qualifyImport({
            uri: String(params.uri ?? ""),
            line: typeof params.line === "number" ? params.line : 0,
            character: typeof params.character === "number" ? params.character : 0,
          });
          reply({ id: message.id, ok: true, result: edit ?? null });
          return;
        }
        case "dispose":
          host.dispose();
          started = false;
          reply({ id: message.id, ok: true, result: null });
          return;
        default:
          throw new Error(`unknown ts worker method ${message.method}`);
      }
    } catch (err) {
      reply({ id: message.id, ok: false, error: { message: err instanceof Error ? err.message : String(err) } });
    }
  })();
});
