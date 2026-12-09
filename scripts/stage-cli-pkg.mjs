#!/usr/bin/env node
/**
 * Stages a clean, standalone npm package for the `c80` CLI into `dist/c80-pkg/`
 * (or `--out <dir>`) and builds a `.tgz` tarball via `npm pack`.
 *
 * Keeps the root VS Code extension `package.json` completely decoupled from
 * standalone npm publishing: zero VS Code metadata, zero `vscode` bundle refs,
 * zero `src/`/`test/`/`*.map` files in the tarball.
 *
 * Usage:
 *   node scripts/stage-cli-pkg.mjs [--out <dir>] [--name <pkgName>] [--no-pack]
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function parseArgs(argv) {
  let outDir = path.join(REPO_ROOT, "dist", "c80-pkg");
  let pkgName = process.env.C80_PKG_NAME || "@utilitydelta/c80";
  let pack = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-pack") {
      pack = false;
      continue;
    }
    if (arg === "--out" && argv[i + 1]) {
      outDir = path.resolve(argv[++i]);
      continue;
    }
    if (arg === "--name" && argv[i + 1]) {
      pkgName = argv[++i];
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return { outDir, pkgName, pack };
}

function readCliVersion() {
  const versionFile = path.join(REPO_ROOT, "src", "cli", "version.ts");
  const text = fs.readFileSync(versionFile, "utf8");
  const match = text.match(/export\s+const\s+C80_VERSION\s*=\s*"([^"]+)"/);
  if (!match) {
    throw new Error(`could not parse C80_VERSION from ${versionFile}`);
  }
  return match[1];
}

function readPyrightDepRange() {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const pyright = rootPkg?.dependencies?.pyright;
  if (typeof pyright !== "string" || pyright.length === 0) {
    throw new Error("root package.json is missing dependencies.pyright");
  }
  return pyright;
}

function assertZeroVscodeCodeRefs(bundlePath) {
  const text = fs.readFileSync(bundlePath, "utf8");
  const lines = text.split(/\r?\n/);
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/vscode/i.test(line)) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }
    hits.push(`${path.basename(bundlePath)}:${i + 1}: ${trimmed.slice(0, 120)}`);
  }
  if (hits.length > 0) {
    throw new Error(`vscode code reference detected in CLI bundle:\n${hits.join("\n")}`);
  }
}

const EXPECTED_TARBALL_ENTRIES = [
  "package/LICENSE",
  "package/README.md",
  "package/SKILL.md",
  "package/dist/c80.cjs",
  "package/dist/c80d.cjs",
  "package/dist/tsWorker.cjs",
  "package/package.json",
];

function main() {
  const { outDir, pkgName, pack } = parseArgs(process.argv.slice(2));
  const version = readCliVersion();
  const pyrightRange = readPyrightDepRange();

  const bundles = ["c80.cjs", "c80d.cjs", "tsWorker.cjs"];
  for (const name of bundles) {
    const src = path.join(REPO_ROOT, "dist", name);
    if (!fs.existsSync(src)) {
      throw new Error(`missing CLI bundle ${src} — run \`npm run build:cli\` first`);
    }
    assertZeroVscodeCodeRefs(src);
  }

  const skillSrc = path.join(REPO_ROOT, "docs", "c80-cli", "SKILL-template.md");
  const readmeSrc = path.join(REPO_ROOT, "docs", "c80-cli", "README.md");
  const licenseSrc = path.join(REPO_ROOT, "LICENSE");
  for (const f of [skillSrc, readmeSrc, licenseSrc]) {
    if (!fs.existsSync(f)) {
      throw new Error(`missing required package file: ${f}`);
    }
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, "dist"), { recursive: true });

  for (const name of bundles) {
    const dest = path.join(outDir, "dist", name);
    fs.copyFileSync(path.join(REPO_ROOT, "dist", name), dest);
    if (name === "c80.cjs") {
      try {
        fs.chmodSync(dest, 0o755);
      } catch {
        // Windows has no chmod bit.
      }
    }
  }
  fs.copyFileSync(skillSrc, path.join(outDir, "SKILL.md"));
  fs.copyFileSync(readmeSrc, path.join(outDir, "README.md"));
  fs.copyFileSync(licenseSrc, path.join(outDir, "LICENSE"));

  const pkgJson = {
    name: pkgName,
    version,
    description:
      "Offline local LSP CLI for coding agents (Rust, Go, TypeScript, Python): file outline, symbol body, budgeted working-set pack, cross-file type shapes, call-hierarchy callers, and compiler-directed verify.",
    license: "Apache-2.0",
    homepage: "https://column80.dev",
    repository: {
      type: "git",
      url: "git+https://github.com/utilitydelta/column-80.git",
    },
    bugs: {
      url: "https://github.com/utilitydelta/column-80/issues",
    },
    keywords: [
      "c80",
      "lsp",
      "cli",
      "coding-agent",
      "claude-code",
      "codex",
      "rust-analyzer",
      "gopls",
      "pyright",
      "typescript",
    ],
    engines: {
      node: ">=22",
    },
    bin: {
      c80: "dist/c80.cjs",
    },
    publishConfig: {
      access: "public",
    },
    files: [
      "dist/c80.cjs",
      "dist/c80d.cjs",
      "dist/tsWorker.cjs",
      "SKILL.md",
      "README.md",
      "LICENSE",
    ],
    dependencies: {
      pyright: pyrightRange,
    },
  };

  fs.writeFileSync(path.join(outDir, "package.json"), `${JSON.stringify(pkgJson, null, 2)}\n`, "utf8");

  if (!pack) {
    console.log(`staged ${pkgName}@${version} in ${outDir}`);
    return;
  }

  const npmCache = fs.mkdtempSync(path.join(os.tmpdir(), "c80-npm-cache-"));
  let packRes;
  try {
    packRes = spawnSync("npm", ["pack", "--cache", npmCache], {
      cwd: outDir,
      env: { ...process.env, npm_config_cache: npmCache, npm_config_update_notifier: "false" },
      encoding: "utf8",
      timeout: 60_000,
    });
  } finally {
    fs.rmSync(npmCache, { recursive: true, force: true });
  }
  if (packRes.status !== 0) {
    throw new Error(`npm pack failed (exit ${packRes.status}): ${packRes.stderr || packRes.stdout}`);
  }
  const tarballName = (packRes.stdout || "").trim().split(/\r?\n/).pop();
  if (!tarballName) {
    throw new Error("npm pack produced no tarball filename");
  }
  const tarballPath = path.join(outDir, tarballName);
  if (!fs.existsSync(tarballPath)) {
    throw new Error(`expected tarball missing: ${tarballPath}`);
  }

  // Verify the tarball contains ONLY the exact expected files.
  const tarRes = spawnSync("tar", ["-tzf", tarballPath], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (tarRes.status !== 0) {
    throw new Error(`tar -tzf failed: ${tarRes.stderr}`);
  }
  const actualEntries = (tarRes.stdout || "")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  const expected = [...EXPECTED_TARBALL_ENTRIES].sort();
  if (JSON.stringify(actualEntries) !== JSON.stringify(expected)) {
    throw new Error(
      `tarball file list mismatch.\nExpected: ${JSON.stringify(expected)}\nActual:   ${JSON.stringify(actualEntries)}`,
    );
  }

  const sizeKb = (fs.statSync(tarballPath).size / 1024).toFixed(1);
  console.log(`packed ${tarballPath} (${sizeKb} KB, ${actualEntries.length} files)`);
}

main();
