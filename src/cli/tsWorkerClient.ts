/**
 * The daemon-side handle for the TypeScript worker thread. Requests are
 * serialized by id; a worker crash rejects every in-flight request so the
 * daemon can mark the extractor `error` and restart it on the next query.
 */
import * as path from "path";
import { Worker } from "worker_threads";
import type { SourceCursor, QualifyEdit } from "../core/extraction";
import type { ShapeOutcomeData, ShapeParams } from "./shapeCore";
import type { CallersOutcomeData, CallersParams } from "./callersCore";
import type { RefsOutcomeData, RefsParams } from "./refsCore";
import type { RemediateParams, RemediateReply } from "./remediateCore";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const START_TIMEOUT_MS = 120_000;
const QUERY_TIMEOUT_MS = 60_000;

export class TsWorkerClient {
  private worker?: Worker;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  /** Spawn the worker and start the project. */
  async start(projectRoot: string): Promise<{ roots: string[] }> {
    if (this.worker !== undefined) {
      throw new Error("ts worker already started");
    }
    const workerPath = path.join(__dirname, "tsWorker.cjs");
    const worker = new Worker(workerPath);
    this.worker = worker;
    worker.on("message", (message: { id: number; ok: boolean; result?: unknown; error?: { message: string } }) => {
      const pending = this.pending.get(message.id);
      if (pending === undefined) {
        return;
      }
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok) {
        pending.resolve(message.result);
      } else {
        pending.reject(new Error(message.error?.message ?? "ts worker failed"));
      }
    });
    const fail = (err: Error) => {
      if (this.worker !== worker) {
        return;
      }
      this.worker = undefined;
      for (const [, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(err);
      }
      this.pending.clear();
    };
    worker.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    worker.on("exit", (code) => fail(new Error(`ts worker exited (code=${code})`)));
    return (await this.request("start", { projectRoot }, START_TIMEOUT_MS)) as { roots: string[] };
  }

  /** False after a crash, exit, or timeout; the pool replaces the handle. */
  isAlive(): boolean {
    return this.worker !== undefined;
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = QUERY_TIMEOUT_MS): Promise<unknown> {
    const worker = this.worker;
    if (worker === undefined) {
      return Promise.reject(new Error("ts worker is not running"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = new Error(`ts worker ${method} timed out after ${timeoutMs}ms`);
        // A timed-out worker is not trustworthy: terminate it so the pool
        // starts a fresh one, instead of leaving a wedged thread behind.
        this.pending.delete(id);
        reject(err);
        this.kill(err);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      worker.postMessage({ id, method, params });
    });
  }

  /** Reject everything in flight and terminate the thread. Idempotent. */
  private kill(err: Error): void {
    const worker = this.worker;
    this.worker = undefined;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    if (worker !== undefined) {
      void worker.terminate();
    }
  }

  async ensureOpen(uri: string, text?: string): Promise<void> {
    await this.request("ensureOpen", text === undefined ? { uri } : { uri, text });
  }

  async applyEdit(uri: string, text: string): Promise<void> {
    await this.request("applyEdit", { uri, text });
  }

  async closeDocument(uri: string): Promise<void> {
    await this.request("closeDocument", { uri });
  }

  async invalidateDiskVersions(): Promise<void> {
    await this.request("invalidateDiskVersions", {});
  }

  async trackedUris(): Promise<string[]> {
    return (await this.request("trackedUris", {})) as string[];
  }

  async documentSymbols(uri: string): Promise<unknown> {
    return await this.request("documentSymbols", { uri });
  }

  async workspaceSymbols(query: string): Promise<unknown> {
    return await this.request("workspaceSymbols", { query });
  }

  async resolveType(name: string): Promise<SourceCursor | undefined> {
    const result = (await this.request("resolveType", { name })) as SourceCursor | null;
    return result ?? undefined;
  }

  async shape(params: ShapeParams): Promise<ShapeOutcomeData> {
    return (await this.request("shape", { ...params })) as ShapeOutcomeData;
  }

  async remediate(params: RemediateParams): Promise<RemediateReply> {
    return (await this.request("remediate", { ...params })) as RemediateReply;
  }

  async qualifyImport(cursor: SourceCursor): Promise<QualifyEdit | undefined> {
    const result = (await this.request("qualifyImport", {
      uri: cursor.uri,
      line: cursor.line,
      character: cursor.character,
    })) as QualifyEdit | null;
    return result ?? undefined;
  }

  async callers(params: CallersParams): Promise<CallersOutcomeData> {
    return (await this.request("callers", { ...params })) as CallersOutcomeData;
  }

  async refs(params: RefsParams): Promise<RefsOutcomeData> {
    return (await this.request("refs", { ...params })) as RefsOutcomeData;
  }

  async dispose(): Promise<void> {
    const worker = this.worker;
    if (worker === undefined) {
      return;
    }
    try {
      await this.request("dispose", {}, 10_000);
    } catch {
      // A dead worker owes no reply.
    }
    this.worker = undefined;
    await worker.terminate();
  }
}
