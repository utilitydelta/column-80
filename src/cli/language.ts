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
