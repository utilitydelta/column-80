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
import { parentPort } from "worker_threads";
import { TsLsExtractor } from "../core/tsLsExtractor";
import type { CallHierarchyIncomingCall, CallHierarchyItem } from "../core/callHierarchyLsp";
import type { QualifyEdit, ReferenceLocation, ReferenceQuery, SourceCursor } from "../core/extraction";
import { callersWithExtractor } from "./callersCore";
import type { CallersExtractor, CallersOutcomeData, CallersParams } from "./callersCore";
import { DEFAULT_SHAPE_BUDGET, shapeWithExtractor } from "./shapeCore";
import type { ShapeOutcomeData, ShapeParams } from "./shapeCore";
import { disambiguateCandidatesByFile, preferWorkspaceTsCandidates } from "./addressing";
import { remediateWithExtractor } from "./remediateCore";
import type { RemediateParams, RemediateReply } from "./remediateCore";
import { tsProjectSpecsFor } from "./tsConfigRefs";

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

/** One or more Language Services, queried in order. A file is opened in every
 *  service (the overlay keyed by path is inert where the file is not part of
 *  the program), and a lookup returns the first real answer. */
class TsHost {
  private readonly entries: TsLsExtractor[] = [];
  private readonly labels: string[] = [];
  private readonly startFailures: string[] = [];
  readonly roots: string[] = [];

  async start(projectRoot: string): Promise<void> {
    this.startFailures.length = 0;
    this.labels.length = 0;
    const specs = tsProjectSpecsFor(projectRoot);
    for (const spec of specs) {
      const label = spec.configPath ?? spec.projectRoot;
      try {
        this.entries.push(
          await TsLsExtractor.start({
            projectRoot: spec.projectRoot,
            ...(spec.configPath !== undefined ? { configPath: spec.configPath } : {}),
          }),
        );
        this.roots.push(spec.projectRoot);
        this.labels.push(label);
      } catch (err) {
        this.startFailures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (this.entries.length === 0) {
      throw new Error(`no TypeScript project could be started (${this.startFailures.join("; ") || "no tsconfig"})`);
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
    const ownerByCursor = new Map<SourceCursor, number>();
    const allCursors: SourceCursor[] = [];
    for (let i = 0; i < this.entries.length; i++) {
      const candidates = this.entries[i].resolveTypeCandidatesByName(params.typeName);
      for (const cursor of candidates) {
        ownerByCursor.set(cursor, i);
        allCursors.push(cursor);
      }
    }
    const preferred = preferWorkspaceTsCandidates(allCursors, params.targetFile);
    const resolved = disambiguateCandidatesByFile(preferred, params.targetFile);
    if (resolved.status !== "ok") {
      return resolved;
    }
    const entryIdx = ownerByCursor.get(resolved.cursor) ?? 0;
    return await shapeWithExtractor(
      this.entries[entryIdx],
      effectiveLang,
      {
        ...params,
        projectRoot: this.roots[entryIdx] ?? params.projectRoot,
      },
      async () => resolved,
    );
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

  async callers(params: CallersParams): Promise<CallersOutcomeData> {
    const entries = this.entries;
    const labels = this.labels;
    const partialFailures: string[] = [];
    const recordFailure = (msg: string): void => {
      if (!partialFailures.includes(msg)) {
        partialFailures.push(msg);
      }
    };

    if (params.skipCallers !== true) {
      for (let i = 0; i < entries.length; i++) {
        if (!entries[i].supportsCallHierarchy()) {
          recordFailure(`${labels[i] ?? `project#${i}`}: call hierarchy unsupported`);
        }
      }
    }

    const composite: CallersExtractor = {
      documentSymbols: (uri) => this.documentSymbols(uri),
      supportsCallHierarchy: () => entries.some((entry) => entry.supportsCallHierarchy()),
      prepareCallHierarchy: async (cursor: SourceCursor): Promise<CallHierarchyItem[]> => {
        const owners = entries
          .map((entry, idx) => ({ entry, idx }))
          .filter(({ entry }) => entry.hasSourceFile(cursor.uri));
        const targets = owners.length > 0 ? owners : entries.map((entry, idx) => ({ entry, idx }));
        const dedup = new Map<string, CallHierarchyItem>();
        let lastErr: unknown;
        let succeeded = false;
        for (const { entry, idx } of targets) {
          if (!entry.supportsCallHierarchy()) {
            continue;
          }
          try {
            const items = await entry.prepareCallHierarchy(cursor);
            succeeded = true;
            for (const item of items) {
              const key = `${item.uri}\u0000${item.selectionRange.start.line}\u0000${item.selectionRange.start.character}\u0000${item.name}`;
              if (!dedup.has(key)) {
                dedup.set(key, item);
              }
            }
          } catch (err) {
            lastErr = err;
            recordFailure(`${labels[idx] ?? `project#${idx}`}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (!succeeded && lastErr !== undefined) {
          throw lastErr;
        }
        return [...dedup.values()];
      },
      incomingCalls: async (item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]> => {
        const mergedByFrom = new Map<string, { from: CallHierarchyItem; ranges: Map<string, CallHierarchyIncomingCall["fromRanges"][number]> }>();
        const addCalls = (calls: readonly CallHierarchyIncomingCall[]): void => {
          for (const call of calls) {
            const fromKey = `${call.from.uri}\u0000${call.from.selectionRange.start.line}\u0000${call.from.selectionRange.start.character}\u0000${call.from.name}`;
            let bucket = mergedByFrom.get(fromKey);
            if (bucket === undefined) {
              bucket = { from: call.from, ranges: new Map() };
              mergedByFrom.set(fromKey, bucket);
            }
            for (const r of call.fromRanges) {
              const rKey = `${r.start.line}\u0000${r.start.character}\u0000${r.end.line}\u0000${r.end.character}`;
              if (!bucket.ranges.has(rKey)) {
                bucket.ranges.set(rKey, r);
              }
            }
          }
        };

        let lastErr: unknown;
        let queried = 0;
        let succeeded = false;
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (!entry.supportsCallHierarchy()) {
            continue;
          }
          let queryItem: CallHierarchyItem | undefined;
          if (entry.hasSourceFile(item.uri)) {
            queryItem = item;
          } else {
            queryItem = entry.findMappedDeclarationItem(item);
          }
          if (queryItem === undefined) {
            // Healthy sibling project that neither includes `item.uri` nor any
            // `.d.ts` declaration mapped from it.
            continue;
          }
          queried += 1;
          try {
            const calls = await entry.incomingCalls(queryItem);
            succeeded = true;
            addCalls(calls);
          } catch (err) {
            lastErr = err;
            recordFailure(`${labels[i] ?? `project#${i}`}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        // If no project contained the file (e.g., deleted/unlocatable URI),
        // delegate to entries[0] so the error propagates instead of faking [].
        if (queried === 0 && entries.length > 0) {
          const calls = await entries[0].incomingCalls(item);
          addCalls(calls);
        } else if (!succeeded && lastErr !== undefined) {
          throw lastErr;
        }
        return [...mergedByFrom.values()].map((b) => ({
          from: b.from,
          fromRanges: [...b.ranges.values()],
        }));
      },
      references: async (cursor: SourceCursor, query?: ReferenceQuery): Promise<ReferenceLocation[]> => {
        const dedup = new Map<string, ReferenceLocation>();
        const synthItem: CallHierarchyItem = {
          name: "",
          kind: 12,
          uri: cursor.uri,
          range: { start: { line: cursor.line, character: cursor.character }, end: { line: cursor.line, character: cursor.character } },
          selectionRange: { start: { line: cursor.line, character: cursor.character }, end: { line: cursor.line, character: cursor.character } },
        };
        for (const entry of entries) {
          let targetCursor: SourceCursor | undefined;
          if (entry.hasSourceFile(cursor.uri)) {
            targetCursor = cursor;
          } else {
            const mapped = entry.findMappedDeclarationItem(synthItem);
            if (mapped !== undefined) {
              targetCursor = {
                uri: mapped.uri,
                line: mapped.selectionRange.start.line,
                character: mapped.selectionRange.start.character,
              };
            }
          }
          if (targetCursor === undefined) {
            continue;
          }
          const refs = await entry.references(targetCursor, query);
          for (const ref of refs) {
            const key = `${ref.uri}\u0000${ref.line}\u0000${ref.character}`;
            if (!dedup.has(key)) {
              dedup.set(key, ref);
            }
          }
        }
        const out = [...dedup.values()];
        return query?.maxResults !== undefined && query.maxResults > 0 ? out.slice(0, query.maxResults) : out;
      },
      definition: async (cursor: SourceCursor) => {
        const owners = entries.filter((entry) => entry.hasSourceFile(cursor.uri));
        const ordered = owners.length > 0 ? [...owners, ...entries.filter((e) => !owners.includes(e))] : entries;
        for (const entry of ordered) {
          const def = await entry.definition(cursor);
          if (def !== undefined) {
            return def;
          }
        }
        return undefined;
      },
    };

    const outcome = await callersWithExtractor(composite, params);
    if (params.skipCallers !== true) {
      const allFailures: string[] = [];
      if (this.startFailures.length > 0) {
        allFailures.push(`failed to start referenced TypeScript project(s): ${this.startFailures.join("; ")}`);
      }
      for (const f of partialFailures) {
        allFailures.push(f);
      }
      if (outcome.status === "ok" && allFailures.length > 0) {
        const detail = allFailures.join("; ");
        outcome.result.provenZero = false;
        outcome.result.unverifiedReason =
          outcome.result.unverifiedReason !== undefined && outcome.result.unverifiedReason.length > 0
            ? `${outcome.result.unverifiedReason}; ${detail}`
            : detail;
      }
    }
    return outcome;
  }

  dispose(): void {
    for (const entry of this.entries) {
      entry.dispose();
    }
    this.entries.length = 0;
    this.roots.length = 0;
    this.labels.length = 0;
    this.startFailures.length = 0;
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
            budget: typeof params.budget === "number" ? params.budget : DEFAULT_SHAPE_BUDGET,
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
        case "callers": {
          if (!started) throw new Error("ts worker is not started");
          const result = await host.callers(params as unknown as CallersParams);
          reply({ id: message.id, ok: true, result });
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
