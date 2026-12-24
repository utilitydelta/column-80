/**
 * Zero-dependency C# lexical scanner for string and char literals.
 *
 * Shared by the CLI scanners and the body-comment harvest (`scaffold.ts`).
 */

type CSharpInterpolationMode = "regular" | "verbatim" | "raw";

/** Scan a C# interpolation format clause (`:format`) starting immediately after
 *  `:`, where `/*`, `//`, `'`, and escaped quotes are raw format text rather
 *  than C# code, stopping at the matching closing brace(s) or terminator. */
function skipCSharpInterpolationFormatClause(
  text: string,
  startIdx: number,
  closeBraces: number,
  mode: CSharpInterpolationMode,
): number {
  let i = startIdx;
  const n = text.length;
  if (mode === "raw") {
    while (i < n) {
      if (text[i] === "}") {
        let count = 0;
        while (i + count < n && text[i + count] === "}") {
          count += 1;
        }
        if (count >= closeBraces) {
          return i + closeBraces;
        }
        i += count;
        continue;
      }
      i += 1;
    }
    return n;
  }
  if (mode === "verbatim") {
    while (i < n) {
      const ch = text[i];
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 2;
          continue;
        }
        return i;
      }
      if (ch === "}") {
        return i + 1;
      }
      i += 1;
    }
    return n;
  }
  while (i < n) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "}") {
      return i + 1;
    }
    if (ch === '"' || ch === "\n") {
      return i;
    }
    i += 1;
  }
  return n;
}

/** Skip a C# interpolation hole `{...}` starting right after the opening
 *  `closeBraces` `{` tokens, tracking nested braces, comments, strings, and
 *  depth-0 `:format` clauses. */
function skipCSharpInterpolationHole(
  text: string,
  startIdx: number,
  closeBraces: number,
  mode: CSharpInterpolationMode,
): number {
  let i = startIdx;
  const n = text.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    const nestedStr = skipCSharpStringOrChar(text, i);
    if (nestedStr >= 0) {
      i = nestedStr;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && ch === ":") {
      if (next === ":") {
        i += 2;
        continue;
      }
      return skipCSharpInterpolationFormatClause(text, i + 1, closeBraces, mode);
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth -= 1;
      } else if (parenDepth === 0 && bracketDepth === 0) {
        let count = 0;
        while (i + count < n && text[i + count] === "}") {
          count += 1;
        }
        if (count >= closeBraces) {
          return i + closeBraces;
        }
        i += count;
        continue;
      }
    }
    i += 1;
  }
  return n;
}

/** If `text[pos]` begins a C# string or char literal (`"..."`, `'...'`,
 *  `@"..."`, `$"..."`, `$@"..."`, `@$"..."`, `"""..."""`, `$$"""..."""`),
 *  return the index immediately past its closing delimiter (or `text.length`
 *  when unclosed). Returns -1 when `text[pos]` does not start a literal. */
export function skipCSharpStringOrChar(text: string, pos: number): number {
  const n = text.length;
  if (pos < 0 || pos >= n) {
    return -1;
  }
  const c = text[pos];
  const next = text[pos + 1] ?? "";

  // Raw string literal (`"""..."""`, optionally prefixed with `$+`).
  if (c === '"' || c === "$") {
    let k = pos;
    while (k < n && text[k] === "$") {
      k += 1;
    }
    const dollarCount = k - pos;
    let q = 0;
    while (k + q < n && text[k + q] === '"') {
      q += 1;
    }
    if (q >= 3) {
      let i = k + q;
      while (i < n) {
        if (dollarCount > 0 && text[i] === "{") {
          let openB = 0;
          while (i + openB < n && text[i + openB] === "{") {
            openB += 1;
          }
          if (openB >= dollarCount) {
            i = skipCSharpInterpolationHole(text, i + openB, dollarCount, "raw");
            continue;
          }
          i += openB;
          continue;
        }
        if (text[i] === '"') {
          let closeQ = 0;
          while (i + closeQ < n && text[i + closeQ] === '"') {
            closeQ += 1;
          }
          if (closeQ >= q) {
            return i + closeQ;
          }
          i += closeQ;
          continue;
        }
        i += 1;
      }
      return n;
    }
  }

  // Verbatim string literal (`@"..."`, `$@"..."`, `@$"..."`).
  const isPlainVerbatim = c === "@" && next === '"';
  const isInterpVerbatim =
    (c === "$" && next === "@" && text[pos + 2] === '"') ||
    (c === "@" && next === "$" && text[pos + 2] === '"');
  if (isPlainVerbatim || isInterpVerbatim) {
    let i = pos + (isPlainVerbatim ? 2 : 3);
    while (i < n) {
      if (isInterpVerbatim && text[i] === "{") {
        if (text[i + 1] === "{") {
          i += 2;
          continue;
        }
        i = skipCSharpInterpolationHole(text, i + 1, 1, "verbatim");
        continue;
      }
      if (isInterpVerbatim && text[i] === "}" && text[i + 1] === "}") {
        i += 2;
        continue;
      }
      if (text[i] === '"') {
        if (text[i + 1] === '"') {
          i += 2;
          continue;
        }
        return i + 1;
      }
      i += 1;
    }
    return n;
  }

  // Regular interpolated string (`$"..."`).
  if (c === "$" && next === '"') {
    let i = pos + 2;
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "{") {
        if (text[i + 1] === "{") {
          i += 2;
          continue;
        }
        i = skipCSharpInterpolationHole(text, i + 1, 1, "regular");
        continue;
      }
      if (ch === "}" && text[i + 1] === "}") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        return i + 1;
      }
      if (ch === "\n") {
        return i;
      }
      i += 1;
    }
    return n;
  }

  // Regular string or char literal (`"..."` / `'...'`).
  if (c === '"' || c === "'") {
    let i = pos + 1;
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === c) {
        return i + 1;
      }
      if (ch === "\n") {
        return i;
      }
      i += 1;
    }
    return n;
  }

  return -1;
}
