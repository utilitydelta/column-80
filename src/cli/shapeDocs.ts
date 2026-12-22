/**
 * Doc summaries for `c80 shape --docs`, collected beside the extractor.
 * `commands/shapeDocs.ts` writes them into the finished output.
 */
import * as fs from "fs";
import type { DocumentSymbolCapable } from "./addressing";
import { CALLABLE_KINDS, extractAttachedDocSummary, outlineWithExtractor, type OutlineSymbol, type OutlineSymbolKind } from "./outlineCore";

export interface ShapeDefDocs {
  name: string;
  doc?: string;
  members: Record<string, string>;
  /** By name, or by `Name(types)` for C# overloads. */
  methods: Record<string, string>;
}

export interface ShapeDefLocation {
  name: string;
  file: string;
  /** 0-based declaration line, when known. */
  line0?: number;
}

/** A field or constructor can share its type's name (Go `Route *Route`). */
const TYPE_KINDS = new Set<OutlineSymbolKind>(["class", "struct", "interface", "trait", "enum", "type"]);

function findType(symbols: readonly OutlineSymbol[], def: ShapeDefLocation): OutlineSymbol | undefined {
  const matches: OutlineSymbol[] = [];
  const visit = (syms: readonly OutlineSymbol[]): void => {
    for (const sym of syms) {
      if (sym.name === def.name && TYPE_KINDS.has(sym.kind)) {
        matches.push(sym);
      }
      visit(sym.children ?? []);
    }
  };
  visit(symbols);
  const line = def.line0 !== undefined ? def.line0 + 1 : undefined;
  const atLine = matches.filter((sym) => line !== undefined && sym.startLine <= line && line <= sym.endLine);
  // Same-named types and no line to tell them apart: no doc beats a wrong one.
  return atLine[atLine.length - 1] ?? (matches.length === 1 ? matches[0] : undefined);
}

const TS_ALIAS_LANGUAGES = new Set(["typescript", "typescriptreact"]);

/** Member docs of `type X = { ... }`, which the outline lists without members. */
function tsAliasMemberDocs(file: string, type: OutlineSymbol, languageId: string): Record<string, string> {
  const docs: Record<string, string> = Object.create(null);
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  let indent: number | undefined;
  for (let i = type.startLine; i < type.endLine; i++) {
    const member = /^(\s+)(?:\/\*\*.*?\*\/\s*)?(?:readonly\s+)?([\w$]+)\??\s*[:(]/.exec(lines[i]);
    if (member === null || /^\s*(?:\*|\/\/)/.test(lines[i])) {
      continue;
    }
    indent ??= member[1].length;
    const doc = member[1].length === indent ? extractAttachedDocSummary(lines, i, i, languageId) : undefined;
    if (doc !== undefined) {
      docs[member[2]] = doc;
    }
  }
  return docs;
}

/** Docs of the type's own callables. Rust and Go declare them outside the type,
 *  so they are found by qualified name (`Pool::take`, `Pool.Take`). */
function methodDocs(symbols: readonly OutlineSymbol[], type: OutlineSymbol, languageId: string): Record<string, string> {
  const outside = languageId === "rust" || languageId === "go";
  const found: OutlineSymbol[] = [];
  const visit = (syms: readonly OutlineSymbol[]): void => {
    for (const sym of syms) {
      const owner = sym.qualifiedName.replace(/\(.*$/, "").split(/::|\./).at(-2);
      if (CALLABLE_KINDS.has(sym.kind) && (!outside || owner === type.name)) {
        found.push(sym);
      }
      if (outside) {
        visit(sym.children ?? []);
      }
    }
  };
  visit(outside ? symbols : (type.children ?? []));
  const uses = new Map<string, number>();
  const keysOf = (sym: OutlineSymbol): string[] => {
    const signature = /[^.]*\(.*\)$/.exec(sym.qualifiedName)?.[0];
    return signature !== undefined && signature !== sym.name ? [sym.name, signature] : [sym.name];
  };
  for (const key of found.flatMap(keysOf)) {
    uses.set(key, (uses.get(key) ?? 0) + 1);
  }
  const docs: Record<string, string> = Object.create(null);
  for (const sym of found) {
    for (const key of keysOf(sym)) {
      if (sym.doc !== undefined && uses.get(key) === 1) {
        docs[key] = sym.doc;
      }
    }
  }
  return docs;
}

/** Doc summaries for each located definition and its direct members. */
export async function collectShapeDocs(
  extractor: DocumentSymbolCapable,
  languageId: string,
  defs: readonly ShapeDefLocation[],
): Promise<ShapeDefDocs[]> {
  const outlines = new Map<string, OutlineSymbol[]>();
  const out: ShapeDefDocs[] = [];
  for (const def of defs) {
    let symbols = outlines.get(def.file);
    if (symbols === undefined) {
      const outline = await outlineWithExtractor(extractor, {
        file: def.file,
        languageId,
        exportedOnly: false,
        depth: 8,
        budget: 0,
      });
      symbols = outline.status === "ok" ? outline.result.symbols : [];
      outlines.set(def.file, symbols);
    }
    const type = findType(symbols, def);
    if (type === undefined) {
      continue;
    }
    // Go prints a named scalar with its package constants, which sit beside it.
    const packageConsts = languageId === "go" && type.kind === "type" ? symbols.filter((sym) => sym.kind === "constant") : [];
    const members: Record<string, string> = Object.create(null);
    const candidates = [...packageConsts, ...(type.children ?? [])];
    const uses = new Map<string, number>();
    for (const { name } of candidates) {
      uses.set(name, (uses.get(name) ?? 0) + 1);
    }
    for (const member of candidates) {
      // A static and an instance member can share a name; which one prints is unknown.
      if (member.doc !== undefined && uses.get(member.name) === 1) {
        members[member.name] = member.doc;
      }
    }
    if (type.children === undefined && TS_ALIAS_LANGUAGES.has(languageId)) {
      Object.assign(members, tsAliasMemberDocs(def.file, type, languageId));
    }
    out.push({ name: def.name, ...(type.doc !== undefined ? { doc: type.doc } : {}), members, methods: methodDocs(symbols, type, languageId) });
  }
  return out;
}
