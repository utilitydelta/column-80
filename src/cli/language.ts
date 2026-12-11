/**
 * The file-extension to VS Code languageId map the CLI addresses by. The
 * languageIds are exactly the ones every `CompilerOracle.appliesTo` accepts,
 * so `verify` never has to ask the toolchain what it is looking at.
 */
import * as path from "path";

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".rs": "rust",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
  ".go": "go",
  ".py": "python",
  ".pyi": "python",
  ".cs": "csharp",
};

/** The languageId for a file path, or undefined when no oracle claims it. */
export function languageForFile(filePath: string): string | undefined {
  return LANGUAGE_BY_EXTENSION[path.extname(filePath).toLowerCase()];
}

/** Every languageId the CLI can dispatch a `CompilerOracle` for. */
export const SUPPORTED_LANGUAGE_IDS: readonly string[] = [
  "rust",
  "typescript",
  "typescriptreact",
  "javascript",
  "javascriptreact",
  "go",
  "python",
  "csharp",
];

const LANGUAGE_FLAG_ALIASES: Readonly<Record<string, string>> = {
  rs: "rust",
  rust: "rust",
  ts: "typescript",
  typescript: "typescript",
  tsx: "typescriptreact",
  typescriptreact: "typescriptreact",
  js: "javascript",
  javascript: "javascript",
  jsx: "javascriptreact",
  javascriptreact: "javascriptreact",
  go: "go",
  py: "python",
  python: "python",
  cs: "csharp",
  csharp: "csharp",
};

/** Normalize a `--lang` CLI flag value (canonical languageId or short alias
 *  `rs`/`ts`/`js`/`py`/`cs`, case-insensitive), or undefined when invalid. */
export function parseLanguageFlag(raw: string): string | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) {
    return undefined;
  }
  return Object.prototype.hasOwnProperty.call(LANGUAGE_FLAG_ALIASES, normalized)
    ? LANGUAGE_FLAG_ALIASES[normalized]
    : undefined;
}

export const VALID_LANGUAGE_FLAG_LIST =
  "rust (rs), typescript (ts), javascript (js), go, python (py), csharp (cs)";
