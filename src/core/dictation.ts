/**
 * The dictation core: what happens to a heard sentence between the recogniser and the FIM
 * prompt. Contract: `session-v65/contracts/phase2-core.md`. No `vscode` import; every function
 * is total, so a malformed input yields the empty-shaped answer rather than a throw, because
 * this sits on a gesture path where a throw would strand the mic indicator on screen.
 *
 * The full stop `cleanTranscript` appends is load-bearing, not cosmetic: a comment without one
 * made the 1.5b model continue the prose instead of writing code, twice in the scout.
 */
import { commentSyntaxFor } from "./fimComment";
import { foldName, spokenWords } from "./spokenName";
import { tightenTokens, wrapTokens, TIGHTEN_COLUMN, TIGHTEN_TAB_WIDTH } from "./tightenRegion";

export interface CleanedTranscript {
  sentence: string;
  stripped: string[];
}

/** Whisper's own noise markers, a CLOSED list: a spoken aside in parentheses is the user's
 *  words and stays (the phase 2 review: "use the fast (unsafe) path" lost its aside under an
 *  any-group rule). `♪` is whisper's music glyph. */
const NOISE_WORDS = "blank_audio|blank audio|music|upbeat music|soft music|inaudible|laughs|laughter|applause|silence|noise|background noise";
const NOISE_MARKER = new RegExp(`\\[(?:${NOISE_WORDS})\\]|\\((?:${NOISE_WORDS})\\)|♪`, "gi");
const FILLER = /^(?:um|umm|uh|uhh|er|erm|ah|hmm|mm|hm)[,.]*$/i;

/** The languages a press dictates into as typed text: no comment, no model, no tighten. */
export const PROSE_LANGUAGES: ReadonlySet<string> = new Set(["markdown", "plaintext"]);

export function isProseLanguage(languageId: string): boolean {
  return PROSE_LANGUAGES.has(languageId);
}

/** Brackets only ever open, so the words go straight in after one: `[x](|` lands `[x](words`. */
const OPEN_BRACKETS = "([{<";
/** Marks that open a span when they follow a space or line start, and close one after a word:
 *  `**|` opens bold, `**bold**|` closes it, `dogs'|` is an apostrophe. */
const SPAN_MARKS = "*_~`\"'";

/** Whether the words inserted at `column` of `lineText` need a separating space. A comment
 *  site separates after any non-space character (`//|` lands `// Sentence.`). A prose site
 *  does too, except after an opening run of markup, where a space would break the construct:
 *  `** text**` is not bold, and typing there inserts no space either. */
export function needsSeparator(lineText: string, column: number, prose: boolean): boolean {
  const before = column > 0 ? lineText[column - 1] : "";
  if (before === "" || /\s/.test(before)) {
    return false;
  }
  if (!prose) {
    return true;
  }
  if (OPEN_BRACKETS.includes(before)) {
    return false;
  }
  let start = column;
  while (start > 0 && (SPAN_MARKS.includes(lineText[start - 1]) || OPEN_BRACKETS.includes(lineText[start - 1]))) {
    start -= 1;
  }
  if (start === column) {
    return true;
  }
  return start > 0 && !/\s/.test(lineText[start - 1]);
}

/** The transcript as the user said it: whitespace collapsed, whisper's noise markers and
 *  spoken fillers removed, no capital or full stop added. Empty when no letter or digit is
 *  left. A prose site inserts this; `cleanTranscript` builds the comment sentence on it. */
export function proseTranscript(raw: string): CleanedTranscript {
  const stripped: string[] = [];
  if (typeof raw !== "string") {
    return { sentence: "", stripped };
  }
  let text = raw.replace(/\s+/g, " ").trim();
  if (text === "") {
    return { sentence: "", stripped };
  }
  text = text.replace(NOISE_MARKER, (marker) => {
    stripped.push(marker);
    return " ";
  });
  const kept: string[] = [];
  for (const word of text.split(" ")) {
    if (word === "") {
      continue;
    }
    if (FILLER.test(word)) {
      stripped.push(word);
      continue;
    }
    kept.push(word);
  }
  text = kept.join(" ").trim();
  if (stripped.length > 0) {
    // Only what a removed filler left behind: "um, retry" leaves ", retry". A sentence that
    // opens with an ellipsis the user spoke keeps it.
    text = text.replace(/^[,.]+\s*/, "").trim();
  }
  // No letter or digit left ("...", "?!") is nothing to say, and a comment of dots would
  // invite the model to continue the prose.
  if (!/[\p{L}\p{N}]/u.test(text)) {
    return { sentence: "", stripped };
  }
  return { sentence: text, stripped };
}

export function cleanTranscript(raw: string): CleanedTranscript {
  const { sentence, stripped } = proseTranscript(raw);
  if (sentence === "") {
    return { sentence, stripped };
  }
  let text = sentence;
  const upper = text[0].toUpperCase();
  if (upper.length === 1) {
    text = upper + text.slice(1);
  }
  const last = text[text.length - 1];
  if (last === "," || last === ";" || last === ":") {
    text = `${text.slice(0, -1)}.`;
  } else if (last !== "." && last !== "!" && last !== "?") {
    text = `${text}.`;
  }
  return { sentence: text, stripped };
}

export interface NameMatch {
  phrase: string;
  identifier: string;
  start: number;
  end: number;
}

export interface NameRefusal {
  phrase: string;
  identifier: string;
  reason: "one-token-in-sentence" | "ambiguous";
}

export interface BacktickResult {
  text: string;
  matched: NameMatch[];
  refused: NameRefusal[];
}

/** A name with what it is. The real corpora collide on case alone (`ClientSet` beside
 *  `client_set`, 87 keys in 5,645 on acme-db, every one a type against a snake name), and the
 *  consumer downstream is the resolver, which wants the type. A bare string is `other`. */
export interface NamedSymbol {
  name: string;
  kind: "type" | "other";
}

const MAX_WINDOW_WORDS = 6;

interface Word {
  start: number;
  end: number;
  core: string;
  coreStart: number;
  coreEnd: number;
  ticked: boolean;
}

/** The [start, end) ranges of paired backticks, paired left to right the way
 *  `tightenTokens` pairs them: an unmatched tick is an ordinary character. */
function tickedRanges(sentence: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let i = sentence.indexOf("`");
  while (i >= 0) {
    const close = sentence.indexOf("`", i + 1);
    if (close < 0) {
      break;
    }
    ranges.push([i, close + 1]);
    i = sentence.indexOf("`", close + 1);
  }
  return ranges;
}

function wordsOf(sentence: string): Word[] {
  const ticked = tickedRanges(sentence);
  const words: Word[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sentence)) !== null) {
    const text = m[0];
    const start = m.index;
    const end = start + text.length;
    const lead = /^[^\p{L}\p{N}]*/u.exec(text)![0].length;
    const trail = /[^\p{L}\p{N}]*$/u.exec(text)![0].length;
    const core = lead + trail >= text.length ? "" : text.slice(lead, text.length - trail);
    words.push({
      start,
      end,
      core,
      coreStart: start + lead,
      coreEnd: core === "" ? start + lead : end - trail,
      // Inside a paired span, or carrying an unpaired tick of its own: either way the word is
      // not a spoken name to re-tick.
      ticked: text.includes("`") || ticked.some(([a, b]) => start < b && end > a),
    });
  }
  return words;
}

export function backtickSpokenNames(
  sentence: string,
  names: readonly (string | NamedSymbol)[],
): BacktickResult {
  if (typeof sentence !== "string") {
    return { text: "", matched: [], refused: [] };
  }
  const result: BacktickResult = { text: sentence, matched: [], refused: [] };
  if (sentence === "" || !Array.isArray(names) || names.length === 0) {
    return result;
  }
  const byFold = new Map<string, NamedSymbol[]>();
  for (const entry of names) {
    const symbol: NamedSymbol | undefined =
      typeof entry === "string"
        ? { name: entry.trim(), kind: "other" }
        : entry !== null && typeof entry === "object" && typeof entry.name === "string"
          ? { name: entry.name.trim(), kind: entry.kind === "type" ? "type" : "other" }
          : undefined;
    if (symbol === undefined || symbol.name === "") {
      continue;
    }
    const key = foldName(symbol.name);
    if (key === "") {
      continue;
    }
    const bucket = byFold.get(key) ?? [];
    const seen = bucket.find((b) => b.name === symbol.name);
    if (seen === undefined) {
      bucket.push(symbol);
    } else if (symbol.kind === "type") {
      seen.kind = "type";
    }
    byFold.set(key, bucket);
  }
  if (byFold.size === 0) {
    return result;
  }

  const words = wordsOf(sentence);
  const spokenCount = words.filter((w) => w.core !== "").length;
  const claimed = new Array<boolean>(words.length).fill(false);
  const replacements: Array<{ start: number; end: number; identifier: string }> = [];
  const seenRefusals = new Set<string>();
  const refuse = (phrase: string, identifier: string, reason: NameRefusal["reason"]) => {
    const key = `${reason} ${phrase.toLowerCase()} ${identifier}`;
    if (seenRefusals.has(key)) {
      return;
    }
    seenRefusals.add(key);
    result.refused.push({ phrase, identifier, reason });
  };

  for (let length = Math.min(MAX_WINDOW_WORDS, words.length); length >= 1; length--) {
    for (let i = 0; i + length <= words.length; i++) {
      let usable = true;
      for (let j = i; j < i + length; j++) {
        // A word with a non-ASCII letter never matches: the fold is ASCII-only by design (the
        // identifiers are), so "über" would fold to "ber" and claim `ber_tile`.
        if (claimed[j] || words[j].ticked || words[j].core === "" || /[^\x00-\x7f]/.test(words[j].core)) {
          usable = false;
          break;
        }
      }
      if (!usable) {
        continue;
      }
      const window = words.slice(i, i + length);
      const phrase = window.map((w) => w.core).join(" ");
      const bucket = byFold.get(foldName(phrase));
      if (bucket === undefined) {
        continue;
      }
      // One TYPE among the collisions breaks the tie; two types, or none, do not.
      const types = bucket.filter((b) => b.kind === "type");
      const chosen = bucket.length === 1 ? bucket[0] : types.length === 1 ? types[0] : undefined;
      // The refusal rule counts spoken words, so a hyphenated name ("multi-shard") is two
      // words and not a one-token match. Checked before ambiguity: a word the rule refuses
      // regardless must not invite the user to disambiguate it.
      if (spokenWords(phrase).length === 1 && spokenCount > 1) {
        refuse(phrase, chosen?.name ?? bucket.map((b) => b.name).join(" | "), "one-token-in-sentence");
        continue;
      }
      if (chosen === undefined) {
        refuse(phrase, bucket.map((b) => b.name).join(" | "), "ambiguous");
        continue;
      }
      const start = window[0].coreStart;
      const end = window[window.length - 1].coreEnd;
      result.matched.push({ phrase, identifier: chosen.name, start, end });
      replacements.push({ start, end, identifier: chosen.name });
      for (let j = i; j < i + length; j++) {
        claimed[j] = true;
      }
    }
  }
  result.matched.sort((a, b) => a.start - b.start);
  replacements.sort((a, b) => b.start - a.start);
  let text = sentence;
  for (const r of replacements) {
    text = `${text.slice(0, r.start)}\`${r.identifier}\`${text.slice(r.end)}`;
  }
  result.text = text;
  return result;
}

const MIN_WRAP_BUDGET = 20;

/** The sentence as a line-comment block, unindented; `injectBeforeCursorLine` adds the indent,
 *  which is why the budget takes the indent's width off the 80 columns. */
export function virtualComment(
  sentence: string,
  languageId: string,
  indentColumns: number = 0,
): string | undefined {
  if (typeof sentence !== "string" || typeof languageId !== "string") {
    return undefined;
  }
  const syntax = commentSyntaxFor(languageId);
  if (syntax === undefined || syntax.line.length === 0) {
    return undefined;
  }
  const token = [...syntax.line].sort((a, b) => a.length - b.length)[0];
  const words = tightenTokens(sentence.replace(/\s+/g, " "));
  if (words.length === 0) {
    return undefined;
  }
  const indent = typeof indentColumns === "number" && Number.isFinite(indentColumns) && indentColumns > 0
    ? Math.floor(indentColumns)
    : 0;
  const budget = Math.max(MIN_WRAP_BUDGET, TIGHTEN_COLUMN - indent);
  const lead = `${token} `;
  return wrapTokens(words, budget, lead, lead, TIGHTEN_TAB_WIDTH).join("\n");
}

function nonNegative(n: number): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}

/** Which slice of the take a streaming partial decodes: the trailing window. */
export function partialWindow(totalMs: number, maxWindowMs: number): { offsetMs: number; durationMs: number } {
  const total = nonNegative(totalMs);
  const window = nonNegative(maxWindowMs);
  const offsetMs = Math.max(0, total - window);
  return { offsetMs, durationMs: total - offsetMs };
}

export const CAPTURE_RATE_HZ = 16000;
const WAV_HEADER_BYTES = 44;

/** The RIFF header for 16kHz mono s16le PCM, so a take goes to the recogniser as a WAV
 *  without a file touching disk. */
export function wavHeader(pcmByteLength: number): Uint8Array {
  const n = Number.isInteger(pcmByteLength) && pcmByteLength > 0 ? Math.min(pcmByteLength, 0xffffffff - 36) : 0;
  const bytes = new Uint8Array(WAV_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      bytes[at + i] = s.charCodeAt(i);
    }
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + n, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, CAPTURE_RATE_HZ, true);
  view.setUint32(28, CAPTURE_RATE_HZ * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, n, true);
  return bytes;
}

export interface DictationTimings {
  pressToFirstBufferMs?: number;
  takeMs: number;
  decodeMs: number;
  fimMs?: number;
  micCloseToGhostMs?: number;
}

const MAX_MS = 1e12;
const clampMs = (n: number | undefined): number => Math.min(nonNegative(n as number), MAX_MS);
const ms = (n: number | undefined): string => `${Math.round(clampMs(n))}ms`;

/** One channel line per gesture, so the latency bar is a number per platform. */
export function timingLine(t: DictationTimings): string {
  const parts = ["[dictate] timings"];
  const timings = t !== null && typeof t === "object" ? t : ({ takeMs: 0, decodeMs: 0 } as DictationTimings);
  if (timings.pressToFirstBufferMs != null) {
    parts.push(`press-to-first-buffer=${ms(timings.pressToFirstBufferMs)}`);
  }
  parts.push(`take=${(Math.round(clampMs(timings.takeMs) / 100) / 10).toFixed(1)}s`);
  parts.push(`decode=${ms(timings.decodeMs)}`);
  if (timings.fimMs != null) {
    parts.push(`fim=${ms(timings.fimMs)}`);
  }
  if (timings.micCloseToGhostMs != null) {
    parts.push(`mic-close-to-ghost=${ms(timings.micCloseToGhostMs)}`);
  }
  return parts.join(" ");
}

export type DictationRefusal =
  | "no-device"
  | "device-denied"
  | "model-missing"
  | "binary-missing"
  | "empty-transcript"
  | "remote"
  | "no-comment-row"
  | "server-down"
  | "fim-disabled";

/** The product's voice on every refusal: what stopped, in one sentence the user can act on. */
export function refusalSentence(kind: DictationRefusal, detail?: string): string {
  switch (kind) {
    case "no-device":
      return 'Column 80: no microphone found. Plug one in, or pick one with "Column 80: Select Microphone".';
    case "device-denied":
      return "Column 80: the microphone would not open. Check the OS microphone permission for VS Code.";
    case "model-missing":
      return 'Column 80: the speech model is not downloaded yet. Click Download in the notification, or run "Column 80: Download Speech Model".';
    case "binary-missing":
      return `Column 80: dictation is not available on ${typeof detail === "string" && detail !== "" ? detail : "this platform"} yet.`;
    case "empty-transcript":
      return "Column 80: heard nothing, so nothing was generated.";
    case "remote":
      return "Column 80: dictation needs the microphone on this machine; not available over Remote yet.";
    case "no-comment-row":
      return `Column 80: dictation does not know how to write a comment in ${typeof detail === "string" && detail !== "" ? detail : "this language"}, so it cannot run here.`;
    case "server-down":
      return "Column 80: the speech recogniser was not running. Dictate again in a moment.";
    case "fim-disabled":
      return 'Column 80: code-line dictation needs tab completion, and column80.fimMode is off. Set column80.fimMode to "on", or dictate inside a comment or markdown file.';
    default:
      return "Column 80: dictation refused.";
  }
}
