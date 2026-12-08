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
import { createRequire } from "node:module";
import * as path from "node:path";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const roots = process.argv.slice(2);
const dirs = roots.length > 0 ? roots : ["src/core", "src/cli"];
const TS_EXT_RE = /\.(?:[mc]?ts|tsx)$/;
const VSCODE_TYPES_PATH_RE = /(?:^|[\\/])@types[\\/]vscode(?:[\\/]|$)/i;

function unwrapExpr(node) {
  let cur = node;
  while (cur) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur)
    ) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return cur;
}

function isStringText(node, expected) {
  const inner = unwrapExpr(node);
  if (!inner) {
    return false;
  }
  return (
    (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) &&
    inner.text === expected
  );
}

function isVscodeLiteral(node) {
  return isStringText(node, "vscode");
}

function isRequireTarget(node) {
  const inner = unwrapExpr(node);
  if (!inner) {
    return false;
  }
  if (ts.isIdentifier(inner) && inner.text === "require") {
    return true;
  }
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "require") {
    return true;
  }
  if (ts.isElementAccessExpression(inner) && isStringText(inner.argumentExpression, "require")) {
    return true;
  }
  return false;
}

function isVscodeLoaderCallee(expr) {
  const inner = unwrapExpr(expr);
  if (!inner) {
    return false;
  }
  if (inner.kind === ts.SyntaxKind.ImportKeyword) {
    return true;
  }
  if (isRequireTarget(inner)) {
    return true;
  }
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "resolve" && isRequireTarget(inner.expression)) {
    return true;
  }
  if (
    ts.isElementAccessExpression(inner) &&
    isStringText(inner.argumentExpression, "resolve") &&
    isRequireTarget(inner.expression)
  ) {
    return true;
  }
  return false;
}

/** Parse a TypeScript source file with the real TypeScript compiler AST so
 *  regex literals, template interpolations (`${import("vscode")}`), UTF-8 BOM
 *  triple-slash directives, path references to `@types/vscode`, wrapped
 *  specifiers, and member/parenthesized `require` calls are checked with
 *  compiler fidelity and zero comment/string false positives. */
function hasVscodeReference(filePath, source) {
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, scriptKind);

  for (const ref of sf.typeReferenceDirectives ?? []) {
    if (ref.fileName === "vscode") {
      return true;
    }
  }
  for (const ref of sf.referencedFiles ?? []) {
    if (typeof ref.fileName === "string" && VSCODE_TYPES_PATH_RE.test(ref.fileName)) {
      return true;
    }
  }

  let found = false;
  const visit = (node) => {
    if (found) {
      return;
    }
    if (ts.isImportDeclaration(node) && isVscodeLiteral(node.moduleSpecifier)) {
      found = true;
      return;
    }
    if (ts.isExportDeclaration(node) && isVscodeLiteral(node.moduleSpecifier)) {
      found = true;
      return;
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      isVscodeLiteral(node.moduleReference.expression)
    ) {
      found = true;
      return;
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      isVscodeLiteral(node.argument.literal)
    ) {
      found = true;
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      isVscodeLiteral(node.arguments[0]) &&
      isVscodeLoaderCallee(node.expression)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function* walk(dir, visitedDirs = new Set()) {
  let realDir;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return;
  }
  if (visitedDirs.has(realDir)) {
    return;
  }
  visitedDirs.add(realDir);

  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let stat;
    try {
      stat = entry.isSymbolicLink() ? fs.statSync(full) : undefined;
    } catch {
      continue; // broken symlink
    }
    if (entry.isDirectory() || stat?.isDirectory()) {
      yield* walk(full, visitedDirs);
    } else if ((entry.isFile() || stat?.isFile()) && TS_EXT_RE.test(entry.name)) {
      yield full;
    }
  }
}

const offenders = [];
const rootErrors = [];
for (const root of dirs) {
  let stat;
  try {
    stat = fs.statSync(root);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    rootErrors.push(`${root} (${msg})`);
    continue;
  }
  if (stat.isFile()) {
    if (hasVscodeReference(root, fs.readFileSync(root, "utf8"))) {
      offenders.push(root);
    }
    continue;
  }
  if (stat.isDirectory()) {
    for (const file of walk(root)) {
      if (hasVscodeReference(file, fs.readFileSync(file, "utf8"))) {
        offenders.push(file);
      }
    }
    continue;
  }
  rootErrors.push(`${root} (not a file or directory)`);
}

if (rootErrors.length > 0) {
  console.error("cli isolation guard could not inspect:");
  for (const err of rootErrors) console.error(`  ${err}`);
  process.exitCode = 1;
}
if (offenders.length > 0) {
  console.error("the CLI tree must not import vscode; found:");
  for (const file of offenders) console.error(`  ${file}`);
  process.exitCode = 1;
}
if (rootErrors.length === 0 && offenders.length === 0) {
  console.log(`cli isolation ok (${dirs.join(", ")})`);
}
