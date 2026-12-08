#!/usr/bin/env node
/**
 * The zero-VS-Code guard the CLI build contract promises.
 *
 * `tsconfig.cli.json` sets `types: ["node"]`, which stops TypeScript from
 * AUTO-including `@types/vscode` globals. It does NOT stop an explicit
 * `import ... from "vscode"` from resolving: TypeScript still finds the
 * package's declarations in `node_modules`. esbuild catches value imports
 * (there is no `vscode` external, so the bundle fails), but a TYPE-ONLY import
 * is erased before bundling and would slip through to a green build.
 *
 * This script is the missing negative test: scan the CLI tree for any
 * `vscode` module reference and fail loudly.
 *
 * Usage: node scripts/check-cli-isolation.mjs [dir ...]
 * Defaults: src/core src/cli
 */
import * as fs from "node:fs";
import * as path from "node:path";

const roots = process.argv.slice(2);
const dirs = roots.length > 0 ? roots : ["src/core", "src/cli"];
const MODULE_REF = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)(["'])vscode\1/g;

/** Comments are not imports. Strip block and line comments before scanning so
 *  a doc comment that names `from "vscode"` is not a false positive. This is a
 *  guard, not a lexer: a string containing `//` can only under-report, never
 *  invent a violation. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walk(full);
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      yield full;
    }
  }
}

const offenders = [];
for (const root of dirs) {
  for (const file of walk(root)) {
    const text = stripComments(fs.readFileSync(file, "utf8"));
    MODULE_REF.lastIndex = 0;
    if (MODULE_REF.test(text)) {
      offenders.push(file);
    }
  }
}

if (offenders.length > 0) {
  console.error("the CLI tree must not import vscode; found:");
  for (const file of offenders) console.error(`  ${file}`);
  process.exitCode = 1;
} else {
  console.log(`cli isolation ok (${dirs.join(", ")})`);
}
