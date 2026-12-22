/**
 * Writes `c80 shape --docs` summaries into finished shapes. Running after every
 * cap, on the bytes they left over, is what keeps docs from costing a field.
 */
import { leadingMemberIdent, type ShapeResult } from "../shapeCore";
import type { ShapeDefDocs } from "../shapeDocs";

const METHODS = -1;

interface Insertion {
  shapeIndex: number;
  /** `METHODS` for the "Methods of" list. */
  defIndex: number;
  /** Line the doc trails; undefined for the type's own line above. */
  line?: number;
  text: string;
}

/** The member a printed line declares, or undefined when its name is only the
 *  start of a qualified one (Go `sub.Node`, C# `IA.V`). */
function declaredMember(line: string): string | undefined {
  const bare = line.replace(/\br#/, "");
  const ident = leadingMemberIdent(bare);
  if (ident === undefined) {
    return undefined;
  }
  const words = bare.split(/([^\p{L}\p{Nd}_$])/u);
  return words[words.indexOf(ident) + 1] === "." ? undefined : ident;
}

/** A line that already carries a comment, ignoring marks inside strings. */
function hasComment(line: string, mark: string): boolean {
  return line.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, "").includes(mark);
}

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The "Methods of `X`:" list that opens a block, or nothing. */
function methodLines(shape: ShapeResult): string[] {
  return shape.block.startsWith("Methods of `") ? shape.block.split("\n\n", 1)[0].split("\n") : [];
}

function insertionsFor(shape: ShapeResult, shapeIndex: number, docs: readonly ShapeDefDocs[]): Insertion[] {
  const mark = shape.languageId === "python" ? "#" : "//";
  const out: Insertion[] = [];
  methodLines(shape).some((line, i) => {
    // Methods from other files follow a `// in <file>` line and are not collected.
    if (line.startsWith("// in ")) {
      return true;
    }
    const methods = docs.find((d) => d.name === shape.defs[0]?.name)?.methods ?? {};
    const name = declaredMember(line);
    const doc = methods[line.split(" : ")[0]] ?? (name !== undefined ? methods[name] : undefined);
    if (i > 0 && doc !== undefined && !hasComment(line, mark)) {
      out.push({ shapeIndex, defIndex: METHODS, line: i, text: `  ${mark} ${doc}` });
    }
    return false;
  });
  shape.defs.forEach((def, defIndex) => {
    const defDocs = docs.find((d) => d.name === def.name);
    if (defDocs === undefined || !shape.block.includes(def.def) || def.def.endsWith(" (shown above)")) {
      return;
    }
    if (defDocs.doc !== undefined) {
      out.push({ shapeIndex, defIndex, text: `${mark} ${defDocs.doc}\n` });
    }
    const lines = def.def.split("\n");
    const header = lines.findIndex((line) => !/^\s*(?:#\[|@|\[)/.test(line));
    // Past any `where` clause: members start after the line that opens the body.
    const opens = lines.findIndex((line, i) => i >= header && /[{(:]\s*$/.test(line));
    if (opens < 0) {
      return;
    }
    const memberIndent = Math.min(...lines.slice(opens + 1).map(indentOf).filter((n) => n > 0));
    const pending = new Map(Object.entries(defDocs.members).map(([name, doc]) => [name.replace(/^r#/, ""), doc]));
    lines.forEach((line, i) => {
      const ident = i > opens && indentOf(line) === memberIndent ? declaredMember(line) : undefined;
      const doc = ident !== undefined ? pending.get(ident) : undefined;
      if (ident !== undefined && doc !== undefined && !hasComment(line, mark)) {
        pending.delete(ident);
        out.push({ shapeIndex, defIndex, line: i, text: `  ${mark} ${doc}` });
      }
    });
  });
  return out;
}

/** Fill `spareBytes` with whole summaries: methods, the requested type, its fields, then
 *  nested types the same way, batch items taking turns. */
export function applyShapeDocs(
  shapes: ReadonlyArray<ShapeResult | undefined>,
  spareBytes: number,
): Array<ShapeResult | undefined> {
  const candidates = shapes
    .flatMap((shape, i) =>
      shape?.defDocs !== undefined ? insertionsFor(shape, i, shape.defDocs).map((ins, order) => ({ ins, order })) : [],
    )
    .sort((a, b) => a.order - b.order || a.ins.shapeIndex - b.ins.shapeIndex);
  let spare = spareBytes;
  const chosen: Insertion[] = [];
  for (const { ins } of candidates) {
    const cost = Buffer.byteLength(ins.text, "utf8");
    if (cost <= spare) {
      spare -= cost;
      chosen.push(ins);
    }
  }
  return shapes.map((shape, shapeIndex) => {
    if (shape === undefined) {
      return undefined;
    }
    const { defDocs: _collected, ...rest } = shape;
    const withDocs = (lines: readonly string[], mine: readonly Insertion[]): string =>
      lines.map((line, i) => line + (mine.find((ins) => ins.line === i)?.text ?? "")).join("\n");
    const plainMethods = methodLines(shape);
    const methods = withDocs(
      plainMethods,
      chosen.filter((ins) => ins.shapeIndex === shapeIndex && ins.defIndex === METHODS),
    );
    let block = methods + shape.block.slice(plainMethods.join("\n").length);
    let from = methods.length;
    const defs = shape.defs.map((def, defIndex) => {
      const at = block.indexOf(def.def, from);
      if (at < 0) {
        return def;
      }
      const mine = chosen.filter((ins) => ins.shapeIndex === shapeIndex && ins.defIndex === defIndex);
      const above = mine.find((ins) => ins.line === undefined)?.text ?? "";
      const text = above + withDocs(def.def.split("\n"), mine);
      block = block.slice(0, at) + text + block.slice(at + def.def.length);
      from = at + text.length;
      return { ...def, def: text };
    });
    return { ...rest, defs, block };
  });
}
