/**
 * Doc-comment text for `c80 outline` and `c80 shape`: one-line summaries (whole
 * sentences from the first paragraph, never a mid-sentence line break), and the
 * whole comment for `outline --comments`.
 */

export const MAX_DOC_SUMMARY_CHARS = 240;

const SECTION_LINE_RE =
  /^(?:args|arguments|parameters|params|returns?|raises|yields?|examples?|notes?|attributes|throws|errors|panics|safety|see also|warnings?|usage|todo)\s*:$/i;
const UNDERLINE_RE = /^[-=~]{3,}$/;
/** Abbreviations whose trailing period never ends a sentence. */
const ABBREVIATION_RE = /(?:^|[^\w.])(?:e\.g|i\.e|vs|cf|approx|mrs?|dr|[a-z](?:\.[a-z])+)$/i;
/** Abbreviations only before a number: `No. 5`, `Fig. 3`. */
const NUMBERED_RE = /(?:^|\W)(?:no|nos|fig|eq|sec|ch|p|pp)$/i;
const ETC_RE = /(?:^|\W)etc$/i;

export function sliceUtf16Safe(text: string, maxUnits: number): string {
  let cut = Math.max(0, Math.min(text.length, maxUnits));
  if (cut > 0 && cut < text.length) {
    const prev = text.charCodeAt(cut - 1);
    const next = text.charCodeAt(cut);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      cut -= 1;
    }
  }
  return text.slice(0, cut);
}

export function clampDocSummary(raw: string): string | undefined {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  if (cleaned.length <= MAX_DOC_SUMMARY_CHARS) {
    return cleaned;
  }
  return `${sliceUtf16Safe(cleaned, MAX_DOC_SUMMARY_CHARS - 3).trimEnd()}...`;
}

/** A line that is structure rather than running prose: it ends a paragraph. */
function isStructuralLine(line: string, next: string | undefined): boolean {
  return (
    /^@[\w-]+(?![\w/-])/.test(line) ||
    /^:[a-z]+\b[^:`]*:(?!`)/i.test(line) ||
    /^#{1,6}\s/.test(line) ||
    /^(?:[-*+]|\d{1,2}[.)])\s/.test(line) ||
    /^(?:```|~~~|\||>>>\s|\.\.\s)/.test(line) ||
    UNDERLINE_RE.test(line) ||
    SECTION_LINE_RE.test(line) ||
    (next !== undefined && UNDERLINE_RE.test(next))
  );
}

/** Offsets just past each sentence end in whitespace-collapsed `text`. */
function sentenceEnds(text: string): number[] {
  const ends: number[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "`") {
      let ticks = 1;
      while (text[i + ticks] === "`") {
        ticks += 1;
      }
      const close = text.indexOf("`".repeat(ticks), i + ticks);
      i = close < 0 ? i + ticks : close + ticks;
      continue;
    }
    if (ch !== "." && ch !== "!" && ch !== "?") {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < text.length && /[)\]"'`”’*_]/.test(text[end])) {
      end += 1;
    }
    if (end === text.length || text[end] === " ") {
      const before = text.slice(0, i);
      const abbreviation =
        ch === "." &&
        (ABBREVIATION_RE.test(before) ||
          (ETC_RE.test(before) && /^ [a-z]/.test(text.slice(end))) ||
          (NUMBERED_RE.test(before) && /^ \d/.test(text.slice(end))));
      if (!abbreviation) {
        ends.push(end);
      }
    }
    i = end;
  }
  return ends;
}

/** Summarise doc lines already stripped of comment markers. Keeps every whole
 *  sentence that ends on the first line; when none does, reads on until the
 *  first sentence (or its paragraph) ends. */
export function summarizeDocLines(docLines: readonly string[]): string | undefined {
  const lines = docLines.map((line) => line.replace(/\s+/g, " ").trim());
  const start = lines.findIndex((line) => line.length > 0);
  if (start < 0) {
    return undefined;
  }
  const first = lines[start];
  if (isStructuralLine(first, lines[start + 1])) {
    return clampDocSummary(first);
  }
  let end = start + 1;
  while (end < lines.length && lines[end].length > 0 && !isStructuralLine(lines[end], lines[end + 1])) {
    end += 1;
  }
  if (end === start + 1) {
    return clampDocSummary(first);
  }
  const text = lines.slice(start, end).join(" ");
  const ends = sentenceEnds(text);
  const onFirstLine = ends.filter((offset) => offset <= first.length);
  return clampDocSummary(text.slice(0, onFirstLine[onFirstLine.length - 1] ?? ends[0] ?? text.length));
}

/** The whole of a doc comment whose markers are already off: shared indentation
 *  and outer blank lines removed, line and paragraph breaks kept, no cap.
 *  `openerLine` says line 0 follows the comment's opener, so its indentation
 *  says nothing about the rest. */
export function dedentDocLines(docLines: readonly string[], openerLine = false): string | undefined {
  const lines = docLines.map((line) => line.trimEnd());
  let shared: string | undefined;
  for (const line of lines.slice(openerLine ? 1 : 0)) {
    if (line !== "") {
      const indent = line.slice(0, line.length - line.trimStart().length);
      shared ??= indent;
      while (!indent.startsWith(shared)) {
        shared = shared.slice(0, -1);
      }
    }
  }
  const text = lines
    .map((line, i) => (openerLine && i === 0 ? line.trimStart() : line.slice(shared?.length ?? 0)))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "");
  return text === "" ? undefined : text;
}
