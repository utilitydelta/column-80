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
import { fileURLToPath, pathToFileURL } from "url";
import { parentPort } from "worker_threads";
import { TsLsExtractor } from "../core/tsLsExtractor";
import type { CallHierarchyIncomingCall, CallHierarchyItem } from "../core/callHierarchyLsp";
import type { QualifyEdit, ReferenceLocation, ReferenceQuery, SourceCursor } from "../core/extraction";
import { applyCallersBudget, callersWithExtractor, DEFAULT_CALLERS_BUDGET } from "./callersCore";
import type { CallersExtractor, CallersOutcomeData, CallersParams } from "./callersCore";
import { canonicalRoot } from "./paths";
import { refsWithExtractor } from "./refsCore";
import type { RefsExtractor, RefsOutcomeData, RefsParams } from "./refsCore";
import { DEFAULT_SHAPE_BUDGET, shapeWithExtractor } from "./shapeCore";
import type { ShapeOutcomeData, ShapeParams } from "./shapeCore";
import {
  canonicalCursorKey,
  disambiguateCandidatesByFile,
  findDocumentSymbolTypeKind,
  lspTypeKindToOutlineKind,
  preferWorkspaceTsCandidates,
  type OutlineSymbolKind,
} from "./addressing";
import { remediateWithExtractor } from "./remediateCore";
import type { RemediateParams, RemediateReply } from "./remediateCore";
import { tsProjectSpecsFor } from "./tsConfigRefs";

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VLQ_LOOKUP = new Map<string, number>([...VLQ_CHARS].map((c, idx) => [c, idx]));

interface InternalTsSourceFile {
  fileName: string;
  text: string;
}

interface InternalTsProgram {
  getSourceFiles(): readonly InternalTsSourceFile[];
  getFileIncludeReasons?(): Map<string, ReadonlyArray<{ kind?: number; file?: string }>>;
}

interface TsNavigateToItem {
  name: string;
  kind: string;
  kindModifiers?: string;
  matchKind?: string;
  fileName: string;
  textSpan: { start: number; length: number };
  containerName?: string;
  containerKind?: string;
}

const TS_NAV_TO_LSP_KIND: Readonly<Record<string, number>> = {
  class: 5,
  "local class": 5,
  interface: 11,
  enum: 10,
  "enum member": 22,
  type: 26,
  method: 6,
  function: 12,
  "local function": 12,
  property: 7,
  getter: 7,
  setter: 7,
  constructor: 9,
  module: 2,
  script: 1,
  var: 13,
  "local var": 13,
  let: 13,
  const: 14,
  parameter: 13,
  alias: 13,
};

function positionAtOffset(text: string, offset: number): { line: number; character: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lastNl = -1;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNl = i;
    }
  }
  return { line, character: clamped - lastNl - 1 };
}

interface InternalTsEntry {
  disposed?: boolean;
  currentFileNames?: () => string[];
  fileText?: (file: string) => string | undefined;
  service?: {
    getProgram?: () => InternalTsProgram | undefined;
    getNavigateToItems?: (
      searchValue: string,
      maxResultCount?: number,
      fileName?: string,
      excludeDtsFiles?: boolean,
      excludeLibFiles?: boolean,
    ) => readonly TsNavigateToItem[];
  };
}

function wordAtCol(line: string, col: number): string {
  if (col < 0 || col >= line.length || !/[A-Za-z0-9_$]/.test(line[col])) {
    return "";
  }
  let start = col;
  let end = col;
  while (start > 0 && /[A-Za-z0-9_$]/.test(line[start - 1])) {
    start -= 1;
  }
  while (end < line.length && /[A-Za-z0-9_$]/.test(line[end])) {
    end += 1;
  }
  return line.slice(start, end);
}

function canonicalFileForUri(uri: string): string | undefined {
  if (!/^file:/i.test(uri)) {
    return undefined;
  }
  try {
    return canonicalRoot(fileURLToPath(uri));
  } catch {
    return undefined;
  }
}

function readIdentAtCursor(cursor: SourceCursor, entries: readonly TsLsExtractor[]): string {
  const filePath = canonicalFileForUri(cursor.uri);
  if (filePath === undefined) {
    return "";
  }
  let text: string | undefined;
  for (const entry of entries) {
    const raw = entry as unknown as InternalTsEntry;
    if (typeof raw.fileText === "function") {
      text = raw.fileText.call(entry, filePath);
      if (text !== undefined) {
        break;
      }
    }
  }
  if (text === undefined) {
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      return "";
    }
  }
  const lines = text.split(/\r?\n/);
  const line = lines[cursor.line];
  return line !== undefined ? wordAtCol(line, cursor.character) : "";
}

/** Pure Source Map v3 reverse lookup for any declaration cursor (callable or
 *  non-callable). Returns the generated `(line, character)` inside the `.d.ts`
 *  file without consulting `prepareCallHierarchy`, preferring exact identifier
 *  matches and refusing unrelated segments on the same line. */
function findGeneratedPosInSourceMap(
  mappings: string,
  targetSourceIdx: number,
  targetLine0: number,
  targetCol0: number,
  dtsLines: readonly string[],
  expectedIdent: string,
): { line: number; character: number } | undefined {
  let genLine = 0;
  let genCol = 0;
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let i = 0;

  const decodeVlq = (): number | undefined => {
    let result = 0;
    let shift = 0;
    while (i < mappings.length) {
      const digit = VLQ_LOOKUP.get(mappings[i++]);
      if (digit === undefined) {
        return undefined;
      }
      result += (digit & 31) << shift;
      if ((digit & 32) === 0) {
        const neg = (result & 1) === 1;
        const val = result >> 1;
        return neg ? -val : val;
      }
      shift += 5;
    }
    return undefined;
  };

  const segments: Array<{ genLine: number; genCol: number; origCol: number }> = [];
  while (i < mappings.length) {
    const ch = mappings[i];
    if (ch === ";") {
      genLine += 1;
      genCol = 0;
      i += 1;
      continue;
    }
    if (ch === ",") {
      i += 1;
      continue;
    }
    const dGenCol = decodeVlq();
    if (dGenCol === undefined) {
      break;
    }
    genCol += dGenCol;
    if (i < mappings.length && mappings[i] !== "," && mappings[i] !== ";") {
      const dSrc = decodeVlq();
      const dOrigLine = decodeVlq();
      const dOrigCol = decodeVlq();
      if (dSrc === undefined || dOrigLine === undefined || dOrigCol === undefined) {
        break;
      }
      srcIdx += dSrc;
      origLine += dOrigLine;
      origCol += dOrigCol;
      if (i < mappings.length && mappings[i] !== "," && mappings[i] !== ";") {
        decodeVlq();
      }
      if (srcIdx === targetSourceIdx && origLine === targetLine0) {
        segments.push({ genLine, genCol, origCol });
      }
    }
  }

  if (segments.length === 0) {
    return undefined;
  }

  const exact = segments.filter((s) => s.origCol === targetCol0);
  if (exact.length > 0) {
    if (expectedIdent.length > 0) {
      const identHit = exact.find((s) => wordAtCol(dtsLines[s.genLine] ?? "", s.genCol) === expectedIdent);
      if (identHit !== undefined) {
        return { line: identHit.genLine, character: identHit.genCol };
      }
    }
    const wordStart = exact.find((s) => {
      const line = dtsLines[s.genLine] ?? "";
      return s.genCol >= 0 && s.genCol < line.length && /[A-Za-z0-9_$]/.test(line[s.genCol]);
    });
    const chosen = wordStart ?? exact[0];
    return { line: chosen.genLine, character: chosen.genCol };
  }

  if (expectedIdent.length > 0) {
    // Cursor fell inside a mapped token span (e.g., mid-identifier or coarse map).
    let bestSpan: { line: number; character: number; delta: number } | undefined;
    for (const seg of segments) {
      if (seg.origCol > targetCol0) {
        continue;
      }
      const line = dtsLines[seg.genLine] ?? "";
      const delta = targetCol0 - seg.origCol;
      const shiftedCol = seg.genCol + delta;
      if (wordAtCol(line, shiftedCol) === expectedIdent) {
        if (bestSpan === undefined || delta < bestSpan.delta) {
          bestSpan = { line: seg.genLine, character: shiftedCol, delta };
        }
      } else if (wordAtCol(line, seg.genCol) === expectedIdent) {
        if (bestSpan === undefined || delta < bestSpan.delta) {
          bestSpan = { line: seg.genLine, character: seg.genCol, delta };
        }
      }
    }
    if (bestSpan !== undefined) {
      return { line: bestSpan.line, character: bestSpan.character };
    }

    // Coarse line-level map: search the mapped `.d.ts` line(s) for the exact identifier
    // closest to the mapped column (only on lines mapped from `targetLine0`).
    let bestWord: { line: number; character: number; dist: number } | undefined;
    const checkedLines = new Set<number>();
    for (const seg of segments) {
      if (checkedLines.has(seg.genLine)) {
        continue;
      }
      checkedLines.add(seg.genLine);
      const line = dtsLines[seg.genLine] ?? "";
      let pos = 0;
      while ((pos = line.indexOf(expectedIdent, pos)) >= 0) {
        const before = pos > 0 ? line[pos - 1] : "";
        const after = line[pos + expectedIdent.length] ?? "";
        if (!/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after)) {
          const dist = Math.abs(pos - seg.genCol);
          if (bestWord === undefined || dist < bestWord.dist) {
            bestWord = { line: seg.genLine, character: pos, dist };
          }
        }
        pos += expectedIdent.length;
      }
    }
    if (bestWord !== undefined) {
      return { line: bestWord.line, character: bestWord.character };
    }
    return undefined;
  }

  let closest: { line: number; character: number; dist: number } | undefined;
  for (const seg of segments) {
    const dist = Math.abs(seg.origCol - targetCol0);
    if (dist <= 2 && (closest === undefined || dist < closest.dist)) {
      closest = { line: seg.genLine, character: seg.genCol, dist };
    }
  }
  return closest !== undefined ? { line: closest.line, character: closest.character } : undefined;
}

function readDeclarationSourceMap(
  sf: InternalTsSourceFile,
): { mapDir: string; sourceRoot: string; sources: unknown[]; mappings: string } | undefined {
  const marker = "sourceMappingURL=";
  const markerIdx = sf.text.lastIndexOf(marker);
  if (markerIdx < 0) {
    return undefined;
  }
  const rawUrl = sf.text
    .slice(markerIdx + marker.length)
    .split(/\r?\n/)[0]
    .replace(/\*\/\s*$/, "")
    .trim();
  if (rawUrl.length === 0) {
    return undefined;
  }

  const sfDir = path.dirname(sf.fileName);
  let mapDir = sfDir;
  let mapJson: { sourceRoot?: unknown; sources?: unknown; mappings?: unknown };

  if (rawUrl.startsWith("data:")) {
    const base64Idx = rawUrl.indexOf(";base64,");
    if (base64Idx < 0) {
      return undefined;
    }
    try {
      const jsonText = Buffer.from(rawUrl.slice(base64Idx + ";base64,".length), "base64").toString("utf8");
      mapJson = JSON.parse(jsonText) as typeof mapJson;
    } catch {
      return undefined;
    }
  } else if (/^file:/i.test(rawUrl)) {
    const mapPath = canonicalFileForUri(rawUrl);
    if (mapPath === undefined) {
      return undefined;
    }
    mapDir = path.dirname(mapPath);
    try {
      mapJson = JSON.parse(fs.readFileSync(mapPath, "utf8")) as typeof mapJson;
    } catch {
      return undefined;
    }
  } else {
    let decodedUrl = rawUrl;
    try {
      decodedUrl = decodeURIComponent(rawUrl);
    } catch {
      decodedUrl = rawUrl;
    }
    const decodedMapPath = path.resolve(sfDir, decodedUrl);
    const rawMapPath = path.resolve(sfDir, rawUrl);
    const mapPath = fs.existsSync(decodedMapPath) ? decodedMapPath : rawMapPath;
    mapDir = path.dirname(mapPath);
    try {
      mapJson = JSON.parse(fs.readFileSync(mapPath, "utf8")) as typeof mapJson;
    } catch {
      return undefined;
    }
  }

  if (!Array.isArray(mapJson.sources) || typeof mapJson.mappings !== "string") {
    return undefined;
  }
  return {
    mapDir,
    sourceRoot: typeof mapJson.sourceRoot === "string" ? mapJson.sourceRoot : "",
    sources: mapJson.sources,
    mappings: mapJson.mappings,
  };
}

export function resolveMapSourceToCanonical(mapDir: string, sourceRoot: string, sourceEntry: string): string[] {
  const candidates: string[] = [];
  const add = (p: string): void => {
    const canon = canonicalRoot(p);
    if (!candidates.includes(canon)) {
      candidates.push(canon);
    }
  };
  if (/^file:/i.test(sourceEntry)) {
    const fromUri = canonicalFileForUri(sourceEntry);
    if (fromUri !== undefined) {
      add(fromUri);
    }
    return candidates;
  }
  let decodedEntry = sourceEntry;
  try {
    decodedEntry = decodeURIComponent(sourceEntry);
  } catch {
    decodedEntry = sourceEntry;
  }
  if (/^file:/i.test(sourceRoot)) {
    try {
      const base = sourceRoot.endsWith("/") ? sourceRoot : `${sourceRoot}/`;
      const fromUrl = canonicalFileForUri(new URL(sourceEntry, base).href);
      if (fromUrl !== undefined) {
        add(fromUrl);
      }
    } catch {
      // fall through to path resolution
    }
    const rootDir = canonicalFileForUri(sourceRoot);
    if (rootDir !== undefined) {
      add(path.resolve(rootDir, sourceEntry));
      if (decodedEntry !== sourceEntry) {
        add(path.resolve(rootDir, decodedEntry));
      }
    }
    return candidates;
  }
  let decodedRoot = sourceRoot;
  try {
    decodedRoot = decodeURIComponent(sourceRoot);
  } catch {
    decodedRoot = sourceRoot;
  }
  add(path.resolve(mapDir, sourceRoot, sourceEntry));
  if (decodedEntry !== sourceEntry) {
    add(path.resolve(mapDir, sourceRoot, decodedEntry));
  }
  if (decodedRoot !== sourceRoot) {
    add(path.resolve(mapDir, decodedRoot, sourceEntry));
    if (decodedEntry !== sourceEntry) {
      add(path.resolve(mapDir, decodedRoot, decodedEntry));
    }
  }
  return candidates;
}

/** Map any source declaration position `(uri, line, character)` to every
 *  corresponding `.d.ts`/`.d.mts`/`.d.cts` declaration position loaded in
 *  `entry`'s TypeScript program via `.d.ts.map` reverse lookup. */
function findMappedDeclarationCursors(
  entry: TsLsExtractor,
  cursor: SourceCursor,
  expectedIdent: string,
): Array<{ cursor: SourceCursor; dtsFile: string }> {
  const raw = entry as unknown as InternalTsEntry;
  if (raw.disposed === true) {
    return [];
  }
  const targetFile = canonicalFileForUri(cursor.uri);
  if (targetFile === undefined) {
    return [];
  }
  const program = raw.service?.getProgram?.();
  if (program === undefined) {
    return [];
  }
  const out: Array<{ cursor: SourceCursor; dtsFile: string }> = [];
  const seen = new Set<string>();
  const tsLibSeg = `${path.sep}node_modules${path.sep}typescript${path.sep}`;

  for (const sf of program.getSourceFiles()) {
    if (!/\.d\.[cm]?ts$/i.test(sf.fileName) || sf.fileName.includes(tsLibSeg)) {
      continue;
    }
    const map = readDeclarationSourceMap(sf);
    if (map === undefined) {
      continue;
    }
    const srcIdx = map.sources.findIndex(
      (s) => typeof s === "string" && resolveMapSourceToCanonical(map.mapDir, map.sourceRoot, s).includes(targetFile),
    );
    if (srcIdx < 0) {
      continue;
    }
    const dtsLines = sf.text.split(/\r?\n/);
    const genPos = findGeneratedPosInSourceMap(
      map.mappings,
      srcIdx,
      cursor.line,
      cursor.character,
      dtsLines,
      expectedIdent,
    );
    if (genPos === undefined) {
      continue;
    }
    const dtsFile = canonicalRoot(sf.fileName);
    const key = `${dtsFile}\u0000${genPos.line}\u0000${genPos.character}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({
        dtsFile,
        cursor: { uri: pathToFileURL(dtsFile).href, line: genPos.line, character: genPos.character },
      });
    }
  }
  return out;
}

/** True when `uri` belongs to `entry`'s configured tsconfig/jsconfig program
 *  (either listed/matched by the config's `fileNames` or transitively imported
 *  by one of those configured root files), as opposed to existing in the
 *  program solely because `ensureOpen` overlaid an unincluded file. */
function isProgramOwnedFile(entry: TsLsExtractor, uri: string): boolean {
  const targetFile = canonicalFileForUri(uri);
  if (targetFile === undefined) {
    return false;
  }
  const raw = entry as unknown as InternalTsEntry;
  if (raw.disposed === true) {
    return false;
  }
  if (typeof raw.currentFileNames !== "function") {
    return entry.hasSourceFile(uri);
  }
  const configured = new Set(raw.currentFileNames.call(entry).map((f) => canonicalRoot(f)));
  if (configured.has(targetFile)) {
    return true;
  }
  const program = raw.service?.getProgram?.();
  const reasonsMap = program?.getFileIncludeReasons?.();
  if (reasonsMap === undefined) {
    return false;
  }
  const byCanon = new Map<string, ReadonlyArray<{ kind?: number; file?: string }>>();
  for (const [f, reasons] of reasonsMap.entries()) {
    byCanon.set(canonicalRoot(f), reasons);
  }
  const visited = new Set<string>();
  const stack = [targetFile];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) {
      continue;
    }
    visited.add(cur);
    const reasons = byCanon.get(cur);
    if (reasons === undefined) {
      continue;
    }
    for (const reason of reasons) {
      if (typeof reason.file !== "string" || reason.file.length === 0) {
        continue;
      }
      const importer = canonicalRoot(reason.file);
      if (configured.has(importer)) {
        return true;
      }
      if (!visited.has(importer)) {
        stack.push(importer);
      }
    }
  }
  return false;
}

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

  workspaceSymbols(query: string): unknown[] {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      return [];
    }
    const out: unknown[] = [];
    const seen = new Set<string>();
    const textCache = new Map<string, string | undefined>();
    for (const entry of this.entries) {
      const internal = entry as unknown as InternalTsEntry;
      if (internal.disposed === true || typeof internal.service?.getNavigateToItems !== "function") {
        continue;
      }
      let hits: readonly TsNavigateToItem[];
      try {
        hits = internal.service.getNavigateToItems(trimmed, 2048, undefined, false, true);
      } catch {
        continue;
      }
      for (const hit of hits) {
        if (typeof hit.name !== "string" || typeof hit.fileName !== "string") {
          continue;
        }
        const file = canonicalRoot(hit.fileName);
        let text = textCache.get(file);
        if (text === undefined && !textCache.has(file)) {
          text = internal.fileText?.(file) ?? internal.fileText?.(hit.fileName);
          if (text === undefined) {
            try {
              text = fs.readFileSync(file, "utf8");
            } catch {
              text = undefined;
            }
          }
          textCache.set(file, text);
        }
        if (text === undefined) {
          continue;
        }
        const startOffset = hit.textSpan?.start ?? 0;
        const endOffset = startOffset + Math.max(0, hit.textSpan?.length ?? 0);
        const start = positionAtOffset(text, startOffset);
        const end = positionAtOffset(text, endOffset);
        const uri = pathToFileURL(file).href;
        const key = `${uri}\u0000${start.line}\u0000${start.character}\u0000${hit.name}\u0000${hit.containerName ?? ""}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        out.push({
          name: hit.name,
          kind: TS_NAV_TO_LSP_KIND[hit.kind] ?? 13,
          ...(typeof hit.containerName === "string" && hit.containerName.length > 0
            ? { containerName: hit.containerName }
            : {}),
          ...(typeof hit.containerKind === "string" && hit.containerKind.length > 0
            ? { containerKind: hit.containerKind }
            : {}),
          ...(typeof hit.kindModifiers === "string" && hit.kindModifiers.length > 0
            ? { kindModifiers: hit.kindModifiers }
            : {}),
          location: {
            uri,
            range: {
              start: { line: start.line, character: start.character },
              end: { line: end.line, character: end.character },
            },
          },
        });
      }
    }
    return out;
  }

  private async collectShapeCandidateKinds(
    cursors: readonly SourceCursor[],
    ownerByCursor: ReadonlyMap<SourceCursor, number>,
    typeName: string,
  ): Promise<Map<string, OutlineSymbolKind>> {
    const kindByKey = new Map<string, OutlineSymbolKind>();
    const docCache = new Map<string, unknown>();
    const missing: Array<{ cursor: SourceCursor; key: string; ownerIdx: number }> = [];

    for (const cursor of cursors) {
      const key = canonicalCursorKey(cursor);
      if (kindByKey.has(key)) {
        continue;
      }
      const ownerIdx = ownerByCursor.get(cursor) ?? 0;
      const cacheKey = `${ownerIdx}\u0000${cursor.uri}`;
      let rawSyms = docCache.get(cacheKey);
      if (rawSyms === undefined && !docCache.has(cacheKey)) {
        try {
          rawSyms = await this.entries[ownerIdx]?.documentSymbols(cursor.uri);
        } catch {
          rawSyms = null;
        }
        docCache.set(cacheKey, rawSyms);
      }
      const foundKind = findDocumentSymbolTypeKind(rawSyms, cursor, typeName, "typescript");
      if (foundKind !== undefined) {
        kindByKey.set(key, foundKind);
      } else {
        missing.push({ cursor, key, ownerIdx });
      }
    }

    if (missing.length > 0) {
      const navByOwner = new Map<number, readonly TsNavigateToItem[]>();
      const textCache = new Map<string, string | undefined>();
      const missingByFileLine = new Map<string, string[]>();
      const missingKeys = new Set<string>();
      for (const m of missing) {
        missingKeys.add(m.key);
        let filePath = m.cursor.uri;
        try {
          filePath = canonicalRoot(fileURLToPath(m.cursor.uri));
        } catch {
          // keep raw URI
        }
        const flKey = `${filePath}\u0000${m.cursor.line}`;
        const list = missingByFileLine.get(flKey);
        if (list !== undefined) list.push(m.key);
        else missingByFileLine.set(flKey, [m.key]);
      }

      for (const m of missing) {
        if (kindByKey.has(m.key)) {
          continue;
        }
        const entry = this.entries[m.ownerIdx];
        const internal = entry as unknown as InternalTsEntry | undefined;
        if (internal === undefined || internal.disposed === true || typeof internal.service?.getNavigateToItems !== "function") {
          continue;
        }
        let hits = navByOwner.get(m.ownerIdx);
        if (hits === undefined) {
          try {
            hits = internal.service.getNavigateToItems(typeName, 2048);
          } catch {
            hits = [];
          }
          navByOwner.set(m.ownerIdx, hits);
        }
        for (const hit of hits) {
          if (typeof hit.name !== "string" || typeof hit.fileName !== "string") {
            continue;
          }
          const lspKind = TS_NAV_TO_LSP_KIND[hit.kind];
          if (lspKind === undefined) {
            continue;
          }
          const outlineKind = lspTypeKindToOutlineKind(lspKind, "typescript");
          if (outlineKind === undefined) {
            continue;
          }
          const file = canonicalRoot(hit.fileName);
          let text = textCache.get(file);
          if (text === undefined && !textCache.has(file)) {
            text = internal.fileText?.(file) ?? internal.fileText?.(hit.fileName);
            if (text === undefined) {
              try {
                text = fs.readFileSync(file, "utf8");
              } catch {
                text = undefined;
              }
            }
            textCache.set(file, text);
          }
          if (text === undefined) {
            continue;
          }
          const start = positionAtOffset(text, hit.textSpan?.start ?? 0);
          const uri = pathToFileURL(file).href;
          const hitKey = canonicalCursorKey({ uri, line: start.line, character: start.character });
          if (missingKeys.has(hitKey) && !kindByKey.has(hitKey)) {
            kindByKey.set(hitKey, outlineKind);
          } else if (hit.name === typeName) {
            const keysAtLine = missingByFileLine.get(`${file}\u0000${start.line}`);
            if (keysAtLine !== undefined) {
              for (const k of keysAtLine) {
                if (!kindByKey.has(k)) {
                  kindByKey.set(k, outlineKind);
                }
              }
            }
          }
        }
      }
    }

    return kindByKey;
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
    let resolved = disambiguateCandidatesByFile(preferred, params.targetFile);
    if (resolved.status === "ambiguous") {
      const kindByKey = await this.collectShapeCandidateKinds(preferred, ownerByCursor, params.typeName);
      resolved = disambiguateCandidatesByFile(preferred, params.targetFile, undefined, kindByKey);
    }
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
        const expectedIdent = readIdentAtCursor(cursor, entries);
        const mappedDtsFiles = new Set<string>();
        let queriedConfigured = 0;

        for (const entry of entries) {
          const targets: Array<{ cursor: SourceCursor; dtsFile?: string }> = [];
          const owned = isProgramOwnedFile(entry, cursor.uri);
          if (owned) {
            queriedConfigured += 1;
            targets.push({ cursor });
          } else {
            const mapped = findMappedDeclarationCursors(entry, cursor, expectedIdent);
            if (mapped.length > 0) {
              for (const m of mapped) {
                mappedDtsFiles.add(m.dtsFile);
                targets.push(m);
              }
            } else if (entry.hasSourceFile(cursor.uri)) {
              targets.push({ cursor });
            }
          }
          for (const target of targets) {
            const refs = await entry.references(target.cursor, query);
            for (const ref of refs) {
              const refCanon = canonicalFileForUri(ref.uri);
              const key = `${refCanon ?? ref.uri}\u0000${ref.line}\u0000${ref.character}`;
              if (!dedup.has(key)) {
                dedup.set(key, ref);
              }
            }
          }
        }
        const out = [...dedup.values()].filter((ref) => {
          if (queriedConfigured > 0 && mappedDtsFiles.size > 0) {
            const refCanon = canonicalFileForUri(ref.uri);
            if (refCanon !== undefined && mappedDtsFiles.has(refCanon)) {
              return false;
            }
          }
          return true;
        });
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
        const effectiveBudget =
          params.budget !== undefined && Number.isInteger(params.budget) && params.budget >= 0
            ? params.budget
            : DEFAULT_CALLERS_BUDGET;
        if (effectiveBudget > 0) {
          outcome.result = applyCallersBudget(outcome.result, params.workspaceRoot, effectiveBudget);
        }
      }
    }
    return outcome;
  }

  async refs(params: RefsParams): Promise<RefsOutcomeData> {
    const entries = this.entries;
    const labels = this.labels;
    const partialFailures: string[] = [];
    const recordFailure = (msg: string): void => {
      if (!partialFailures.includes(msg)) {
        partialFailures.push(msg);
      }
    };

    const composite: RefsExtractor = {
      documentSymbols: (uri) => this.documentSymbols(uri),
      references: async (cursor: SourceCursor, query?: ReferenceQuery): Promise<ReferenceLocation[]> => {
        const dedup = new Map<string, ReferenceLocation>();
        const expectedIdent = readIdentAtCursor(cursor, entries);
        const mappedDtsFiles = new Set<string>();
        let lastErr: unknown;
        let succeeded = false;
        let queried = 0;
        let queriedConfigured = 0;

        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const label = labels[i] ?? `project#${i}`;
          const rawEntry = entry as unknown as InternalTsEntry;
          if (rawEntry.disposed === true) {
            recordFailure(`${label}: TypeScript language service is disposed`);
            continue;
          }

          const targets: Array<{ cursor: SourceCursor; dtsFile?: string }> = [];
          const owned = isProgramOwnedFile(entry, cursor.uri);
          if (owned) {
            queriedConfigured += 1;
            targets.push({ cursor });
            // Also check for emitted `.d.ts` files mapped from `cursor.uri` in
            // hybrid configs that import both source and declaration builds.
            for (const m of findMappedDeclarationCursors(entry, cursor, expectedIdent)) {
              mappedDtsFiles.add(m.dtsFile);
              targets.push(m);
            }
          } else {
            const mapped = findMappedDeclarationCursors(entry, cursor, expectedIdent);
            if (mapped.length > 0) {
              for (const m of mapped) {
                mappedDtsFiles.add(m.dtsFile);
                targets.push(m);
              }
            } else if (entry.hasSourceFile(cursor.uri)) {
              // File is only present via transient overlay (outside tsconfig
              // include/files). Query for best-effort same-file visibility, but
              // do NOT increment `queriedConfigured` so `provenZero` stays false.
              targets.push({ cursor });
            }
          }

          if (targets.length === 0) {
            continue;
          }

          for (const target of targets) {
            queried += 1;
            try {
              const program = rawEntry.service?.getProgram?.();
              if (rawEntry.service !== undefined && program === undefined) {
                throw new Error("TypeScript program unavailable");
              }
              const refs = await entry.references(target.cursor, query);
              succeeded = true;
              for (const ref of refs) {
                const refCanon = canonicalFileForUri(ref.uri);
                const key = `${refCanon ?? ref.uri}\u0000${ref.line}\u0000${ref.character}`;
                if (!dedup.has(key)) {
                  dedup.set(key, ref);
                }
              }
            } catch (err) {
              lastErr = err;
              recordFailure(`${label}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
        if (queried === 0) {
          recordFailure("target file is not included in any loaded TypeScript project (0 projects queried)");
        } else if (queriedConfigured === 0) {
          recordFailure("target file is not included in any loaded tsconfig.json project");
        }
        if (queried > 0 && !succeeded && lastErr !== undefined) {
          throw lastErr;
        }
        const out = [...dedup.values()].filter((ref) => {
          if (queriedConfigured > 0 && mappedDtsFiles.size > 0) {
            const refCanon = canonicalFileForUri(ref.uri);
            if (refCanon !== undefined && mappedDtsFiles.has(refCanon)) {
              return false;
            }
          }
          return true;
        });
        return query?.maxResults !== undefined && query.maxResults > 0 ? out.slice(0, query.maxResults) : out;
      },
    };

    const outcome = await refsWithExtractor(composite, params);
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
        case "workspaceSymbols":
          if (!started) throw new Error("ts worker is not started");
          reply({ id: message.id, ok: true, result: host.workspaceSymbols(String(params.query ?? "")) });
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
            ...(Array.isArray(params.seenTransitive)
              ? { seenTransitive: params.seenTransitive.filter((s): s is string => typeof s === "string") }
              : {}),
            ...(params.batchSlot === true ? { batchSlot: true } : {}),
            ...(params.docs === true ? { docs: true } : {}),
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
        case "refs": {
          if (!started) throw new Error("ts worker is not started");
          const result = await host.refs(params as unknown as RefsParams);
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
