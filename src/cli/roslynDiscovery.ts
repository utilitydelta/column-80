/**
 * Offline cross-platform discovery for `dotnet`, Roslyn Language Server, C#
 * workspaces (`.slnx`/`.sln`/`.csproj`), and NuGet restore health.
 *
 * Strictly offline and free of `vscode` module imports: editor extension paths
 * (`.vscode/extensions`, `.vscode-server/extensions`, `.cursor/extensions`,
 * `.antigravity/extensions`) are scanned strictly as filesystem directories.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { isIgnoredScanDir } from "./ignoreDirs";
import { canonicalRoot } from "./paths";

export interface RoslynFsProbe {
  existsSync(p: string): boolean;
  isFileSync(p: string): boolean;
  readdirSync(p: string): string[];
}

export type RoslynServerResolution =
  | { ok: true; kind: "bin"; serverBin: string; source: string }
  | { ok: true; kind: "dll"; serverDll: string; dotnetBin: string; source: string }
  | { ok: false; code: "toolchain-missing"; message: string };

export interface CSharpWorkspace {
  mode: "solution" | "projects";
  projectRoot: string;
  solution?: string;
  projects: string[];
}

export interface CSharpRestoreHealth {
  restored: boolean;
  unrestoredProjects: string[];
  warning?: string;
}

const DEFAULT_FS_PROBE: RoslynFsProbe = {
  existsSync(p: string): boolean {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  },
  isFileSync(p: string): boolean {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
  readdirSync(p: string): string[] {
    return fs.readdirSync(p);
  },
};

const ROSLYN_INSTALL_CMD = "dotnet tool install --global roslyn-language-server --prerelease";

const EDITOR_EXTENSION_DIRS: ReadonlyArray<readonly [string, string]> = [
  [".vscode", "extensions"],
  [".vscode-server", "extensions"],
  [".cursor", "extensions"],
  [".antigravity", "extensions"],
];

const CS_EXTRA_SKIP_DIRS = new Set([
  // Avoid auto-crawling embedded test-fixture or scratch/spike projects when
  // scanning downward from a workspace root (explicit `--root` inside them
  // still detects its own depth-0 manifest directly).
  "fixtures",
  "__fixtures__",
  "testdata",
  "spikes",
  "scratch",
  "sessions",
]);
const CS_SKIP_DIRS = new Set(["bin", "obj", ".git", "node_modules", ...CS_EXTRA_SKIP_DIRS]);
const CSHARP_EXT_PREFIX = "ms-dotnettools.csharp-";
// VS Code target-platform suffixes appended to stable release folders must be
// stripped before SemVer parsing so stable builds are not ranked as prerelease.
const PLATFORM_SUFFIX_RE = /-(?:linux|darwin|win32|alpine|web)(?:-(?:x64|arm64|armhf|ia32))?$/i;

function readEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") {
    const trimmed = direct.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (platform === "win32") {
    const lower = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) {
        const val = env[key];
        if (typeof val === "string") {
          const trimmed = val.trim();
          return trimmed.length > 0 ? trimmed : undefined;
        }
      }
    }
  }
  return undefined;
}

function splitPathEnv(rawPath: string | undefined, platform: NodeJS.Platform): string[] {
  if (rawPath === undefined || rawPath.length === 0) {
    return [];
  }
  const delimiter = platform === "win32" ? path.win32.delimiter : path.posix.delimiter;
  const out: string[] = [];
  for (const segment of rawPath.split(delimiter)) {
    let dir = segment.trim();
    if (platform === "win32" && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
    }
    if (dir.length > 0) {
      out.push(dir);
    }
  }
  return out;
}

function toolchainMissing(detail: string): RoslynServerResolution {
  return {
    ok: false,
    code: "toolchain-missing",
    message:
      `${detail}. Install Roslyn via \`${ROSLYN_INSTALL_CMD}\` ` +
      `(requires .NET 10.0 runtime; .slnx requires .NET SDK >= 9.0.200) ` +
      `or set C80_ROSLYN_BIN / C80_ROSLYN_DLL to a local Microsoft.CodeAnalysis.LanguageServer executable or DLL.`,
  };
}

function resolveHomeDir(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDir?: string,
): string {
  if (homeDir !== undefined) {
    return homeDir;
  }
  const envHome =
    platform === "win32"
      ? readEnv(env, "USERPROFILE", platform)
      : readEnv(env, "HOME", platform);
  return envHome ?? os.homedir();
}

/** Resolve the `dotnet` host binary (`dotnet.exe` on Windows) across `PATH`,
 *  `DOTNET_ROOT` (+ `DOTNET_ROOT(x86)` on Windows), `DOTNET_CLI_HOME/.dotnet`,
 *  `homeDir/.dotnet`, and OS standard installation directories. */
export function resolveDotnetBin(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fsProbe: RoslynFsProbe = DEFAULT_FS_PROBE,
  homeDir?: string,
): string | undefined {
  const resolvedHome = resolveHomeDir(env, platform, homeDir);
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const exeName = platform === "win32" ? "dotnet.exe" : "dotnet";

  const candidateDirs: string[] = [];
  for (const dir of splitPathEnv(readEnv(env, "PATH", platform), platform)) {
    candidateDirs.push(dir);
  }

  const dotnetRoot = readEnv(env, "DOTNET_ROOT", platform);
  if (dotnetRoot !== undefined) {
    candidateDirs.push(dotnetRoot);
  }
  if (platform === "win32") {
    const dotnetRootX86 = readEnv(env, "DOTNET_ROOT(x86)", platform);
    if (dotnetRootX86 !== undefined) {
      candidateDirs.push(dotnetRootX86);
    }
  }

  const cliHome = readEnv(env, "DOTNET_CLI_HOME", platform);
  if (cliHome !== undefined) {
    candidateDirs.push(pathMod.join(cliHome, ".dotnet"));
  }
  if (resolvedHome.length > 0) {
    candidateDirs.push(pathMod.join(resolvedHome, ".dotnet"));
  }

  if (platform === "win32") {
    const programFiles = readEnv(env, "ProgramFiles", platform) ?? "C:\\Program Files";
    candidateDirs.push(pathMod.join(programFiles, "dotnet"));
  } else if (platform === "darwin") {
    candidateDirs.push("/usr/local/share/dotnet", "/opt/homebrew/opt/dotnet/libexec");
  } else {
    candidateDirs.push("/usr/share/dotnet", "/usr/lib/dotnet");
  }

  for (const dir of candidateDirs) {
    const full = pathMod.join(dir, exeName);
    if (fsProbe.isFileSync(full)) {
      return full;
    }
  }
  return undefined;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
}

function parseCSharpExtensionSemver(dirName: string): ParsedSemver | undefined {
  if (!dirName.toLowerCase().startsWith(CSHARP_EXT_PREFIX)) {
    return undefined;
  }
  const rest = dirName.slice(CSHARP_EXT_PREFIX.length).replace(PLATFORM_SUFFIX_RE, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(rest);
  if (match === null) {
    return undefined;
  }
  const prerelease: Array<number | string> =
    match[4] !== undefined
      ? match[4]
          .split(/[.-]/)
          .filter((part) => part.length > 0)
          .map((part) => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()))
      : [];
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function compareSemverDesc(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) {
    return b.major - a.major;
  }
  if (a.minor !== b.minor) {
    return b.minor - a.minor;
  }
  if (a.patch !== b.patch) {
    return b.patch - a.patch;
  }
  // Stable releases sort ahead of prereleases of the same major.minor.patch.
  if (a.prerelease.length === 0 && b.prerelease.length === 0) {
    return 0;
  }
  if (a.prerelease.length === 0) {
    return -1;
  }
  if (b.prerelease.length === 0) {
    return 1;
  }
  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === y) {
      continue;
    }
    if (typeof x === "number" && typeof y === "number") {
      return y - x;
    }
    if (typeof x === "number") {
      return 1;
    }
    if (typeof y === "number") {
      return -1;
    }
    return x < y ? 1 : -1;
  }
  return b.prerelease.length - a.prerelease.length;
}

interface ExtensionCandidate {
  kind: "bin" | "dll";
  filePath: string;
  semver: ParsedSemver;
  extIndex: number;
  source: string;
}

/** Resolve a local Roslyn Language Server executable or DLL in strict order:
 *  1. `C80_ROSLYN_BIN` > `C80_ROSLYN_DLL` (fail fast if set and invalid)
 *  2. `roslyn-language-server` on `PATH`, `DOTNET_CLI_HOME/.dotnet/tools`, `homeDir/.dotnet/tools`
 *  3. Editor extensions (`ms-dotnettools.csharp-*`) sorted by numeric SemVer descending. */
export function resolveRoslynServer(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  fsProbe: RoslynFsProbe = DEFAULT_FS_PROBE,
  homeDir?: string,
): RoslynServerResolution {
  const resolvedHome = resolveHomeDir(env, platform, homeDir);
  const pathMod = platform === "win32" ? path.win32 : path.posix;

  // 1. Explicit env pins fail fast with zero fallback.
  const pinnedBin = readEnv(env, "C80_ROSLYN_BIN", platform);
  if (pinnedBin !== undefined) {
    if (!fsProbe.isFileSync(pinnedBin)) {
      return toolchainMissing(`C80_ROSLYN_BIN does not point to an existing file: ${pinnedBin}`);
    }
    return { ok: true, kind: "bin", serverBin: pinnedBin, source: "env:C80_ROSLYN_BIN" };
  }

  const pinnedDll = readEnv(env, "C80_ROSLYN_DLL", platform);
  if (pinnedDll !== undefined) {
    if (!fsProbe.isFileSync(pinnedDll)) {
      return toolchainMissing(`C80_ROSLYN_DLL does not point to an existing file: ${pinnedDll}`);
    }
    const dotnetBin = resolveDotnetBin(env, platform, fsProbe, resolvedHome);
    if (dotnetBin === undefined) {
      return toolchainMissing(`C80_ROSLYN_DLL (${pinnedDll}) requires a dotnet host binary, but dotnet was not found`);
    }
    return { ok: true, kind: "dll", serverDll: pinnedDll, dotnetBin, source: "env:C80_ROSLYN_DLL" };
  }

  // 2. Official global/local dotnet tool (`roslyn-language-server`).
  const toolExe = platform === "win32" ? "roslyn-language-server.exe" : "roslyn-language-server";
  for (const dir of splitPathEnv(readEnv(env, "PATH", platform), platform)) {
    const candidate = pathMod.join(dir, toolExe);
    if (fsProbe.isFileSync(candidate)) {
      return { ok: true, kind: "bin", serverBin: candidate, source: "PATH" };
    }
  }

  const cliHome = readEnv(env, "DOTNET_CLI_HOME", platform);
  if (cliHome !== undefined) {
    const candidate = pathMod.join(cliHome, ".dotnet", "tools", toolExe);
    if (fsProbe.isFileSync(candidate)) {
      return { ok: true, kind: "bin", serverBin: candidate, source: "DOTNET_CLI_HOME/.dotnet/tools" };
    }
  }

  if (resolvedHome.length > 0) {
    const candidate = pathMod.join(resolvedHome, ".dotnet", "tools", toolExe);
    if (fsProbe.isFileSync(candidate)) {
      return { ok: true, kind: "bin", serverBin: candidate, source: "home/.dotnet/tools" };
    }
  }

  // 3. Editor extension bundles across all 4 locations, ranked together by numeric SemVer descending.
  const apphostName =
    platform === "win32" ? "Microsoft.CodeAnalysis.LanguageServer.exe" : "Microsoft.CodeAnalysis.LanguageServer";
  const dllName = "Microsoft.CodeAnalysis.LanguageServer.dll";
  const candidates: ExtensionCandidate[] = [];

  if (resolvedHome.length > 0) {
    for (let extIndex = 0; extIndex < EDITOR_EXTENSION_DIRS.length; extIndex++) {
      const [rootSeg, subSeg] = EDITOR_EXTENSION_DIRS[extIndex];
      const extRoot = pathMod.join(resolvedHome, rootSeg, subSeg);
      let entries: string[];
      try {
        entries = fsProbe.readdirSync(extRoot);
      } catch {
        continue;
      }
      for (const entry of entries) {
        const semver = parseCSharpExtensionSemver(entry);
        if (semver === undefined) {
          continue;
        }
        const roslynDir = pathMod.join(extRoot, entry, ".roslyn");
        const apphost = pathMod.join(roslynDir, apphostName);
        if (fsProbe.isFileSync(apphost)) {
          candidates.push({
            kind: "bin",
            filePath: apphost,
            semver,
            extIndex,
            source: `extension:${rootSeg}/${subSeg}/${entry}`,
          });
          continue;
        }
        const dll = pathMod.join(roslynDir, dllName);
        if (fsProbe.isFileSync(dll)) {
          candidates.push({
            kind: "dll",
            filePath: dll,
            semver,
            extIndex,
            source: `extension:${rootSeg}/${subSeg}/${entry}`,
          });
        }
      }
    }
  }

  candidates.sort((a, b) => {
    const sem = compareSemverDesc(a.semver, b.semver);
    if (sem !== 0) {
      return sem;
    }
    if (a.kind !== b.kind) {
      return a.kind === "bin" ? -1 : 1;
    }
    if (a.extIndex !== b.extIndex) {
      return a.extIndex - b.extIndex;
    }
    return a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0;
  });

  let dotnetChecked = false;
  let dotnetBin: string | undefined;
  let foundDllWithoutDotnet: string | undefined;

  for (const cand of candidates) {
    if (cand.kind === "bin") {
      return { ok: true, kind: "bin", serverBin: cand.filePath, source: cand.source };
    }
    if (!dotnetChecked) {
      dotnetChecked = true;
      dotnetBin = resolveDotnetBin(env, platform, fsProbe, resolvedHome);
    }
    if (dotnetBin !== undefined) {
      return { ok: true, kind: "dll", serverDll: cand.filePath, dotnetBin, source: cand.source };
    }
    foundDllWithoutDotnet ??= cand.filePath;
  }

  if (foundDllWithoutDotnet !== undefined) {
    return toolchainMissing(
      `Found Roslyn Language Server DLL (${foundDllWithoutDotnet}) but no dotnet host binary was found`,
    );
  }
  return toolchainMissing("Roslyn Language Server was not found on PATH, in dotnet tools, or in editor extensions");
}

function findGitRoot(startDir: string): string | undefined {
  let dir = canonicalRoot(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function isWithinDir(candidate: string, boundary: string): boolean {
  const rel = path.relative(boundary, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function pathKey(p: string): string {
  const canon = canonicalRoot(p);
  return process.platform === "win32" ? canon.toLowerCase() : canon;
}

function listFilesInDir(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function rankSolutionsInDir(dir: string, files: readonly string[]): string[] {
  const dirBase = path.basename(dir).toLowerCase();
  const solutions = files.filter((name) => {
    const lower = name.toLowerCase();
    return lower.endsWith(".slnx") || lower.endsWith(".sln");
  });
  solutions.sort((a, b) => {
    const aSlnx = a.toLowerCase().endsWith(".slnx") ? 0 : 1;
    const bSlnx = b.toLowerCase().endsWith(".slnx") ? 0 : 1;
    if (aSlnx !== bSlnx) {
      return aSlnx - bSlnx;
    }
    const aBase = path.basename(a, path.extname(a)).toLowerCase();
    const bBase = path.basename(b, path.extname(b)).toLowerCase();
    const aDirMatch = aBase === dirBase ? 0 : 1;
    const bDirMatch = bBase === dirBase ? 0 : 1;
    if (aDirMatch !== bDirMatch) {
      return aDirMatch - bDirMatch;
    }
    if (a.length !== b.length) {
      return a.length - b.length;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return solutions.map((name) => canonicalRoot(path.join(dir, name)));
}

function csprojFilesInDir(dir: string, files: readonly string[]): string[] {
  return files
    .filter((name) => name.toLowerCase().endsWith(".csproj"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => canonicalRoot(path.join(dir, name)));
}

/** Parse `.csproj` paths referenced by a `.slnx` or classic `.sln` file,
 *  normalizing both Windows `\` and POSIX `/` separators against the solution dir. */
function parseSolutionProjects(solutionPath: string): string[] {
  let content: string;
  try {
    content = fs.readFileSync(solutionPath, "utf8");
  } catch {
    return [];
  }
  const slnDir = path.dirname(solutionPath);
  const isSlnx = solutionPath.toLowerCase().endsWith(".slnx");
  const rawPaths: string[] = [];

  if (isSlnx) {
    const cleaned = content.replace(/<!--[\s\S]*?-->/g, "");
    const re = /<Project\b[^>]*\bPath\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const p = (m[1] ?? m[2] ?? "").trim();
      if (p.toLowerCase().endsWith(".csproj")) {
        rawPaths.push(p);
      }
    }
  } else {
    const re = /^\s*Project\s*\([^)]*\)\s*=\s*"[^"]*"\s*,\s*"([^"]+)"/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const p = (m[1] ?? "").trim();
      if (p.toLowerCase().endsWith(".csproj")) {
        rawPaths.push(p);
      }
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawPaths) {
    const segments = raw.replace(/\\/g, "/").split("/").filter((seg) => seg.length > 0);
    const resolved = canonicalRoot(
      path.isAbsolute(raw) ? raw : path.resolve(slnDir, ...segments),
    );
    const key = pathKey(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

/** Bounded recursive scan (up to `maxDepth`, default 4) for non-ignored `*.csproj`
 *  files under `rootDir`, skipping `bin/`, `obj/`, `.git/`, `node_modules/`,
 *  embedded fixture directories (`fixtures/`, `__fixtures__/`, `testdata/`), and
 *  hidden directories while still detecting depth-0 manifests directly inside an
 *  explicit fixture root. */
export function findCsprojFiles(rootDir: string, maxDepth = 4): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".csproj")) {
        const full = canonicalRoot(path.join(dir, entry.name));
        const key = pathKey(full);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(full);
        }
        continue;
      }
      if (!entry.isDirectory() || depth >= maxDepth) {
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (isIgnoredScanDir(entry.name, { skipHidden: true }) || CS_EXTRA_SKIP_DIRS.has(lower)) {
        continue;
      }
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(canonicalRoot(rootDir), 0);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/** True when `dir` directly contains a `.slnx`, `.sln`, or `.csproj` file. */
export function hasCSharpManifestInDir(dir: string): boolean {
  const files = listFilesInDir(dir);
  return files.some((name) => {
    const lower = name.toLowerCase();
    return lower.endsWith(".slnx") || lower.endsWith(".sln") || lower.endsWith(".csproj");
  });
}

function parseProjectReferences(csprojPath: string): string[] {
  const cleaned = readCleanedXml(csprojPath);
  if (cleaned === undefined) {
    return [];
  }
  const dir = path.dirname(csprojPath);
  const out: string[] = [];
  let itemDefDepth = 0;
  for (const tag of scanMsbuildTags(cleaned)) {
    if (tag.closing) {
      if (tag.name === "itemdefinitiongroup" && itemDefDepth > 0) {
        itemDefDepth -= 1;
      }
      continue;
    }
    if (tag.name === "itemdefinitiongroup") {
      if (!tag.selfClosing) {
        itemDefDepth += 1;
      }
      continue;
    }
    if (itemDefDepth > 0 || tag.name !== "projectreference") {
      continue;
    }
    const includeAttr = tag.attrs.get("include");
    if (includeAttr === undefined) {
      continue;
    }
    for (const part of includeAttr.split(";")) {
      const raw = part.trim();
      if (!raw.toLowerCase().endsWith(".csproj") || /[$@%*?<>]/.test(raw)) {
        continue;
      }
      const segments = raw.replace(/\\/g, "/").split("/").filter((seg) => seg.length > 0);
      out.push(canonicalRoot(path.isAbsolute(raw) ? raw : path.resolve(dir, ...segments)));
    }
  }
  return out;
}

/** Expand seed `.csproj` paths with all transitively referenced
 *  `<ProjectReference>` projects, terminating cleanly on cycles (`A -> B -> A`). */
function expandTransitiveProjects(seedProjects: readonly string[]): string[] {
  const out: string[] = [];
  const visited = new Set<string>();
  const queue: string[] = [...seedProjects];

  while (queue.length > 0) {
    const proj = canonicalRoot(queue.shift()!);
    const key = pathKey(proj);
    if (visited.has(key)) {
      continue;
    }
    visited.add(key);
    out.push(proj);
    for (const refProj of parseProjectReferences(proj)) {
      if (!visited.has(pathKey(refProj))) {
        queue.push(refProj);
      }
    }
  }
  return out;
}

/** Collect C# workspace manifests under `projectRoot` for `DiskSync` invalidation:
 *  root `.slnx`/`.sln`, `Directory.Build.props`, `Directory.Build.targets`,
 *  `Directory.Packages.props` (including ancestor auto-imported files above a
 *  nested project root and any transitive `<ProjectReference>` project), and
 *  referenced `*.csproj` files (for solution roots) or recursive non-ignored
 *  `*.csproj` files up to depth 4 plus their transitive `<ProjectReference>`
 *  projects (for project-only roots). */
export function collectCSharpManifests(
  projectRoot: string,
  skipDirs: ReadonlySet<string> = CS_SKIP_DIRS,
  maxDepth = 4,
): string[] {
  const root = canonicalRoot(projectRoot);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    const full = canonicalRoot(p);
    const key = pathKey(full);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(full);
    }
  };

  add(path.join(root, "Directory.Build.props"));
  add(path.join(root, "Directory.Build.targets"));
  add(path.join(root, "Directory.Packages.props"));

  const ancestorBoundary = findGitRoot(root) ?? path.parse(root).root;
  for (const autoFile of MSBUILD_AUTO_IMPORT_FILES) {
    for (const found of collectMsbuildAutoImportFiles(root, autoFile, ancestorBoundary)) {
      add(found.filePath);
    }
  }

  const rootFiles = listFilesInDir(root);
  for (const name of rootFiles) {
    const lower = name.toLowerCase();
    if (lower.endsWith(".slnx") || lower.endsWith(".sln")) {
      add(path.join(root, name));
    }
  }

  const addProjectAndAutoImports = (proj: string): void => {
    add(proj);
    const projDir = canonicalRoot(path.dirname(proj));
    add(path.join(projDir, "Directory.Build.props"));
    add(path.join(projDir, "Directory.Build.targets"));
    add(path.join(projDir, "Directory.Packages.props"));
    let dir = projDir;
    while (isWithinDir(dir, root)) {
      add(path.join(dir, "Directory.Build.props"));
      add(path.join(dir, "Directory.Build.targets"));
      add(path.join(dir, "Directory.Packages.props"));
      if (dir === root) {
        break;
      }
      const parent = canonicalRoot(path.dirname(dir));
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
    const projBoundary = findGitRoot(projDir) ?? path.parse(projDir).root;
    for (const autoFile of MSBUILD_AUTO_IMPORT_FILES) {
      for (const found of collectMsbuildAutoImportFiles(projDir, autoFile, projBoundary)) {
        add(found.filePath);
      }
    }
  };

  // When rooted at a solution with declared projects, track the solution's own
  // project graph (including transitive `<ProjectReference>` edges and ancestor
  // `Directory.Build.{props,targets}` / `Directory.Packages.props` files) so
  // edits to unreferenced sibling `.csproj` roots never spuriously restart the
  // solution extractor.
  const ws = discoverCSharpWorkspace(root, root);
  if (
    ws !== undefined &&
    ws.mode === "solution" &&
    ws.solution !== undefined &&
    ws.projects.length > 0 &&
    canonicalRoot(ws.projectRoot) === root
  ) {
    for (const proj of expandTransitiveProjects(ws.projects)) {
      addProjectAndAutoImports(proj);
    }
    out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return out;
  }

  const walkedCsprojs: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (lower.endsWith(".csproj")) {
          const full = path.join(dir, entry.name);
          add(full);
          walkedCsprojs.push(full);
        } else if (
          lower === "directory.build.props" ||
          lower === "directory.build.targets" ||
          lower === "directory.packages.props" ||
          (depth === 0 && (lower.endsWith(".slnx") || lower.endsWith(".sln")))
        ) {
          add(path.join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isDirectory() || depth >= maxDepth) {
        continue;
      }
      if (
        skipDirs.has(entry.name) ||
        isIgnoredScanDir(entry.name, { skipHidden: true }) ||
        CS_EXTRA_SKIP_DIRS.has(entry.name.toLowerCase())
      ) {
        continue;
      }
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(root, 0);
  for (const proj of expandTransitiveProjects(walkedCsprojs)) {
    addProjectAndAutoImports(proj);
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

function discoverCSharpWorkspaceInternal(
  startPath: string,
  repoRoot: string | undefined,
  allowDownwardFallback: boolean,
): CSharpWorkspace | undefined {
  const absStart = canonicalRoot(startPath);
  let startIsFile = false;
  try {
    startIsFile = fs.statSync(absStart).isFile();
  } catch {
    startIsFile = /\.(?:cs|csproj|slnx?)$/i.test(absStart);
  }
  const startDir = startIsFile ? canonicalRoot(path.dirname(absStart)) : absStart;

  if (startIsFile && /\.slnx?$/i.test(absStart) && fs.existsSync(absStart)) {
    return {
      mode: "solution",
      projectRoot: startDir,
      solution: absStart,
      projects: expandTransitiveProjects(parseSolutionProjects(absStart)),
    };
  }

  const explicitBoundary = repoRoot !== undefined ? canonicalRoot(repoRoot) : undefined;
  const boundary = explicitBoundary ?? findGitRoot(startDir) ?? path.parse(startDir).root;

  let nearestCsprojDir: string | undefined;
  let nearestCsprojs: string[] = [];
  const explicitCsproj = startIsFile && /\.csproj$/i.test(absStart);
  if (explicitCsproj) {
    nearestCsprojDir = startDir;
    nearestCsprojs = [absStart];
  }
  let foundSlnDir: string | undefined;
  let foundSlnPath: string | undefined;

  let dir = startDir;
  for (;;) {
    const files = listFilesInDir(dir);
    if (nearestCsprojDir === undefined) {
      const csprojs = csprojFilesInDir(dir, files);
      if (csprojs.length > 0) {
        nearestCsprojDir = dir;
        nearestCsprojs = csprojs;
      }
    }
    if (foundSlnPath === undefined) {
      const solutions = rankSolutionsInDir(dir, files);
      if (solutions.length > 0) {
        foundSlnDir = dir;
        foundSlnPath = solutions[0];
        break;
      }
    }
    if (dir === boundary) {
      break;
    }
    const parent = canonicalRoot(path.dirname(dir));
    if (parent === dir) {
      break;
    }
    if (explicitBoundary !== undefined && !isWithinDir(parent, explicitBoundary)) {
      break;
    }
    dir = parent;
  }

  if (foundSlnPath !== undefined && foundSlnDir !== undefined) {
    const slnProjects = expandTransitiveProjects(parseSolutionProjects(foundSlnPath));
    if (slnProjects.length === 0) {
      // A 0-project empty solution leaves Roslyn blind; fall back to real
      // `.csproj` files whenever any exist, while keeping solution mode if no
      // `.csproj` exists under `foundSlnDir`.
      if (nearestCsprojDir !== undefined && nearestCsprojs.length > 0) {
        if (explicitCsproj) {
          return {
            mode: "projects",
            projectRoot: nearestCsprojDir,
            projects: expandTransitiveProjects(nearestCsprojs),
          };
        }
        const discovered = findCsprojFiles(nearestCsprojDir, 4);
        return {
          mode: "projects",
          projectRoot: nearestCsprojDir,
          projects: expandTransitiveProjects(discovered.length > 0 ? discovered : nearestCsprojs),
        };
      }
      const discovered = findCsprojFiles(foundSlnDir, 4);
      if (discovered.length > 0) {
        return {
          mode: "projects",
          projectRoot: foundSlnDir,
          projects: expandTransitiveProjects(discovered),
        };
      }
      return {
        mode: "solution",
        projectRoot: foundSlnDir,
        solution: foundSlnPath,
        projects: [],
      };
    }

    if (nearestCsprojDir !== undefined && nearestCsprojs.length > 0) {
      const slnSet = new Set(slnProjects.map(pathKey));
      const referencesNearest = nearestCsprojs.some((p) => slnSet.has(pathKey(p)));
      // Never drop a non-empty root solution when directory-anchored on the
      // solution directory itself; only fall back to an unreferenced `.csproj`
      // when file-anchored or when starting in a subdirectory below `foundSlnDir`.
      const belowSlnDir = foundSlnDir !== nearestCsprojDir;
      if (!referencesNearest && (belowSlnDir || startIsFile)) {
        return {
          mode: "projects",
          projectRoot: nearestCsprojDir,
          projects: expandTransitiveProjects(nearestCsprojs),
        };
      }
    }
    return {
      mode: "solution",
      projectRoot: foundSlnDir,
      solution: foundSlnPath,
      projects: slnProjects,
    };
  }

  if (nearestCsprojDir !== undefined) {
    if (explicitCsproj) {
      return {
        mode: "projects",
        projectRoot: nearestCsprojDir,
        projects: expandTransitiveProjects(nearestCsprojs),
      };
    }
    const projects = findCsprojFiles(nearestCsprojDir, 4);
    return {
      mode: "projects",
      projectRoot: nearestCsprojDir,
      projects: expandTransitiveProjects(projects.length > 0 ? projects : nearestCsprojs),
    };
  }

  if (allowDownwardFallback && !startIsFile) {
    const projects = findCsprojFiles(startDir, 4);
    if (projects.length > 0) {
      return {
        mode: "projects",
        projectRoot: startDir,
        projects: expandTransitiveProjects(projects),
      };
    }
  }

  return undefined;
}

/** Discover the C# workspace (`.slnx`/`.sln` or `.csproj` set) enclosing
 *  `startPath`, bounded upward by `repoRoot` (or enclosing `.git` root / fs root). */
export function discoverCSharpWorkspace(startPath: string, repoRoot?: string): CSharpWorkspace | undefined {
  return discoverCSharpWorkspaceInternal(startPath, repoRoot, true);
}

/** Upward-only variant used by `languagesAtRoot` before its depth-2 monorepo walk. */
export function discoverCSharpWorkspaceUpward(startPath: string, repoRoot?: string): CSharpWorkspace | undefined {
  return discoverCSharpWorkspaceInternal(startPath, repoRoot, false);
}

const MSBUILD_AUTO_IMPORT_FILES = [
  "Directory.Build.props",
  "Directory.Build.targets",
  "Directory.Packages.props",
] as const;

const MSBUILD_PACKAGE_ITEM_TAGS = new Set([
  "packagereference",
  "globalpackagereference",
  "packagedownload",
]);

const MSBUILD_CONDITIONAL_CONTAINER_TAGS = new Set([
  "choose",
  "when",
  "otherwise",
  "target",
]);

interface MsbuildFileEntry {
  filePath: string;
  content: string;
}

interface MsbuildXmlTag {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  attrs: Map<string, string>;
  start: number;
  end: number;
}

interface CSharpPackageDependencies {
  hasAnyDeclaredReference: boolean;
  unconditionalPackageIds: string[];
}

type AssetsCheckOutcome =
  | { kind: "valid" }
  | { kind: "missing" }
  | { kind: "failed" }
  | { kind: "stale"; missingPackages: string[] };

function readCleanedXml(filePath: string): string | undefined {
  let raw: string;
  try {
    if (!fs.statSync(filePath).isFile()) {
      return undefined;
    }
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return withoutBom.replace(/<!--[\s\S]*?-->/g, "");
}

/** Collect MSBuild auto-imported ancestor files (`Directory.Build.props`,
 *  `Directory.Build.targets`, or `Directory.Packages.props`) walking upward from
 *  `startDir` to `boundary`. Matches MSBuild's default: stop at the nearest
 *  matching file unless it chains upward via `GetPathOfFileAbove(...)`. Returns
 *  entries in MSBuild evaluation order (outermost parent first -> nearest last). */
function collectMsbuildAutoImportFiles(
  startDir: string,
  fileName: string,
  boundary: string,
): MsbuildFileEntry[] {
  const found: MsbuildFileEntry[] = [];
  let dir = canonicalRoot(startDir);
  for (;;) {
    const candidate = path.join(dir, fileName);
    const cleaned = readCleanedXml(candidate);
    if (cleaned !== undefined) {
      found.push({ filePath: canonicalRoot(candidate), content: cleaned });
      if (!/GetPathOfFileAbove\s*\(/i.test(cleaned)) {
        break;
      }
    }
    if (dir === boundary) {
      break;
    }
    const parent = canonicalRoot(path.dirname(dir));
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  found.reverse();
  return found;
}

function isXmlNameChar(ch: string): boolean {
  return /[A-Za-z0-9_.:-]/.test(ch);
}

/** Linear-time XML tag/attribute scanner respecting quoted attribute values
 *  (so `>` or `/` inside `Condition="..."` never terminates a tag early) and
 *  skipping XML comments (including unclosed `<!--`), CDATA sections, and
 *  processing instructions. */
function scanMsbuildTags(cleanedXml: string): MsbuildXmlTag[] {
  const tags: MsbuildXmlTag[] = [];
  const len = cleanedXml.length;
  let i = 0;

  while (i < len) {
    const lt = cleanedXml.indexOf("<", i);
    if (lt < 0 || lt + 1 >= len) {
      break;
    }
    const next = cleanedXml[lt + 1];
    if (next === "!") {
      if (cleanedXml.startsWith("<!--", lt)) {
        const endComment = cleanedXml.indexOf("-->", lt + 4);
        i = endComment < 0 ? len : endComment + 3;
      } else if (cleanedXml.startsWith("<![CDATA[", lt)) {
        const endCdata = cleanedXml.indexOf("]]>", lt + 9);
        i = endCdata < 0 ? len : endCdata + 3;
      } else {
        const endDecl = cleanedXml.indexOf(">", lt + 2);
        i = endDecl < 0 ? len : endDecl + 1;
      }
      continue;
    }
    if (next === "?") {
      const endPi = cleanedXml.indexOf("?>", lt + 2);
      i = endPi < 0 ? len : endPi + 2;
      continue;
    }
    if (next === "/") {
      let pos = lt + 2;
      while (pos < len && /\s/.test(cleanedXml[pos])) {
        pos++;
      }
      const nameStart = pos;
      while (pos < len && isXmlNameChar(cleanedXml[pos])) {
        pos++;
      }
      const name = cleanedXml.slice(nameStart, pos).toLowerCase();
      const gt = cleanedXml.indexOf(">", pos);
      const end = gt < 0 ? len : gt + 1;
      if (name.length > 0) {
        tags.push({ name, closing: true, selfClosing: false, attrs: new Map(), start: lt, end });
      }
      i = end;
      continue;
    }

    let pos = lt + 1;
    const nameStart = pos;
    while (pos < len && isXmlNameChar(cleanedXml[pos])) {
      pos++;
    }
    if (pos === nameStart) {
      i = lt + 1;
      continue;
    }
    const name = cleanedXml.slice(nameStart, pos).toLowerCase();
    const attrs = new Map<string, string>();
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && /\s/.test(cleanedXml[pos])) {
        pos++;
      }
      if (pos >= len) {
        break;
      }
      if (cleanedXml[pos] === ">") {
        pos++;
        break;
      }
      if (cleanedXml[pos] === "/" && cleanedXml[pos + 1] === ">") {
        selfClosing = true;
        pos += 2;
        break;
      }
      const attrStart = pos;
      while (pos < len && isXmlNameChar(cleanedXml[pos])) {
        pos++;
      }
      if (pos === attrStart) {
        pos++;
        continue;
      }
      const attrName = cleanedXml.slice(attrStart, pos).toLowerCase();
      while (pos < len && /\s/.test(cleanedXml[pos])) {
        pos++;
      }
      if (cleanedXml[pos] !== "=") {
        continue;
      }
      pos++;
      while (pos < len && /\s/.test(cleanedXml[pos])) {
        pos++;
      }
      if (pos >= len) {
        break;
      }
      const quote = cleanedXml[pos];
      if (quote === '"' || quote === "'") {
        pos++;
        const valStart = pos;
        const closeQuote = cleanedXml.indexOf(quote, pos);
        if (closeQuote < 0) {
          pos = len;
          break;
        }
        attrs.set(attrName, cleanedXml.slice(valStart, closeQuote));
        pos = closeQuote + 1;
      } else {
        const valStart = pos;
        while (pos < len && !/[\s/>]/.test(cleanedXml[pos])) {
          pos++;
        }
        attrs.set(attrName, cleanedXml.slice(valStart, pos));
      }
    }

    tags.push({ name, closing: false, selfClosing, attrs, start: lt, end: pos });
    i = pos;
  }

  return tags;
}

function isLiteralPackageId(id: string): boolean {
  return id.length > 0 && !/[$@%(*?<>\s]/.test(id);
}

interface PackageCollectState {
  activeLiteralIds: Map<string, string>;
  unconditionalLiteralIds: Map<string, string>;
  hasDynamicOrConditionalInclude: boolean;
}

function applyMsbuildFilePackageDeps(
  cleanedXml: string,
  state: PackageCollectState,
  preScannedTags?: readonly MsbuildXmlTag[],
): void {
  const stack: Array<{ tag: string; conditional: boolean; itemDef: boolean }> = [];
  let conditionalDepth = 0;
  let itemDefDepth = 0;

  for (const tag of preScannedTags ?? scanMsbuildTags(cleanedXml)) {
    if (tag.closing) {
      for (let idx = stack.length - 1; idx >= 0; idx--) {
        if (stack[idx].tag === tag.name) {
          while (stack.length > idx) {
            const popped = stack.pop()!;
            if (popped.conditional) {
              conditionalDepth -= 1;
            }
            if (popped.itemDef) {
              itemDefDepth -= 1;
            }
          }
          break;
        }
      }
      continue;
    }

    const condAttr = tag.attrs.get("condition");
    const hasCondition = condAttr !== undefined && condAttr.trim().length > 0;
    const tagIsConditional = hasCondition || MSBUILD_CONDITIONAL_CONTAINER_TAGS.has(tag.name);
    const isItemDef = tag.name === "itemdefinitiongroup";

    // `<PackageVersion>` (CPM version pins) and `<PackageReference Update=...>`
    // never add active package references; `<ItemDefinitionGroup>` only sets
    // default metadata. Only `Include=` on active package tags adds references.
    if (itemDefDepth === 0 && MSBUILD_PACKAGE_ITEM_TAGS.has(tag.name)) {
      const effectiveConditional = conditionalDepth > 0 || hasCondition;
      const includeAttr = tag.attrs.get("include");
      const removeAttr = tag.attrs.get("remove");

      if (includeAttr !== undefined) {
        for (const raw of includeAttr.split(";")) {
          const id = raw.trim();
          if (id.length === 0) {
            continue;
          }
          if (isLiteralPackageId(id)) {
            const key = id.toLowerCase();
            if (effectiveConditional) {
              state.hasDynamicOrConditionalInclude = true;
            } else {
              if (!state.activeLiteralIds.has(key)) {
                state.activeLiteralIds.set(key, id);
              }
              if (!state.unconditionalLiteralIds.has(key)) {
                state.unconditionalLiteralIds.set(key, id);
              }
            }
          } else {
            state.hasDynamicOrConditionalInclude = true;
          }
        }
      }

      if (removeAttr !== undefined) {
        for (const raw of removeAttr.split(";")) {
          const id = raw.trim();
          if (id.length === 0) {
            continue;
          }
          if (isLiteralPackageId(id)) {
            const key = id.toLowerCase();
            // Even a conditional Remove can exclude the package on some TFMs/configs,
            // so drop it from unconditional stale-asset expectations while keeping
            // `activeLiteralIds` intact unless the Remove itself is unconditional.
            state.unconditionalLiteralIds.delete(key);
            if (!effectiveConditional) {
              state.activeLiteralIds.delete(key);
            }
          } else {
            state.unconditionalLiteralIds.clear();
          }
        }
      }
    }

    if (!tag.selfClosing) {
      stack.push({ tag: tag.name, conditional: tagIsConditional, itemDef: isItemDef });
      if (tagIsConditional) {
        conditionalDepth += 1;
      }
      if (isItemDef) {
        itemDefDepth += 1;
      }
    }
  }
}

function isAutoImportDisabledInCsproj(
  cleanedCsproj: string,
  tags: readonly MsbuildXmlTag[],
  propertyName: string,
): boolean {
  const targetProp = propertyName.toLowerCase();
  const stack: Array<{ tag: string; conditional: boolean }> = [];
  let conditionalDepth = 0;
  let openProp: { end: number; unconditional: boolean; hasChild: boolean } | undefined;
  let disabled = false;

  for (const tag of tags) {
    if (tag.closing) {
      if (
        openProp !== undefined &&
        tag.name === targetProp &&
        stack.length > 0 &&
        stack[stack.length - 1].tag === targetProp
      ) {
        if (!openProp.hasChild) {
          const val = cleanedCsproj.slice(openProp.end, tag.start).trim().toLowerCase();
          if (openProp.unconditional) {
            disabled = val === "false";
          } else if (val !== "false") {
            disabled = false;
          }
        }
        openProp = undefined;
      }
      for (let idx = stack.length - 1; idx >= 0; idx--) {
        if (stack[idx].tag === tag.name) {
          while (stack.length > idx) {
            const popped = stack.pop()!;
            if (popped.conditional) {
              conditionalDepth -= 1;
            }
            if (popped.tag === targetProp) {
              openProp = undefined;
            }
          }
          break;
        }
      }
      continue;
    }

    if (openProp !== undefined) {
      openProp.hasChild = true;
    }

    const condAttr = tag.attrs.get("condition");
    const hasCondition = condAttr !== undefined && condAttr.trim().length > 0;
    const tagIsConditional = hasCondition || MSBUILD_CONDITIONAL_CONTAINER_TAGS.has(tag.name);

    if (tag.name === targetProp && stack.length > 0 && stack[stack.length - 1].tag === "propertygroup") {
      if (tag.selfClosing) {
        disabled = false;
      } else {
        openProp = {
          end: tag.end,
          unconditional: conditionalDepth === 0 && !hasCondition,
          hasChild: false,
        };
      }
    }

    if (!tag.selfClosing) {
      stack.push({ tag: tag.name, conditional: tagIsConditional });
      if (tagIsConditional) {
        conditionalDepth += 1;
      }
    }
  }

  return disabled;
}

/** Collect NuGet package dependencies declared by `csprojPath` AND its MSBuild
 *  auto-imported ancestor files (`Directory.Build.props`, `Directory.Packages.props`,
 *  `Directory.Build.targets`) in MSBuild evaluation order. */
function collectCSharpPackageDependencies(csprojPath: string): CSharpPackageDependencies {
  const csprojCleaned = readCleanedXml(csprojPath);
  if (csprojCleaned === undefined) {
    return { hasAnyDeclaredReference: false, unconditionalPackageIds: [] };
  }
  const csprojTags = scanMsbuildTags(csprojCleaned);
  const csprojDir = canonicalRoot(path.dirname(csprojPath));
  const boundary = findGitRoot(csprojDir) ?? path.parse(csprojDir).root;

  const propsFiles = isAutoImportDisabledInCsproj(csprojCleaned, csprojTags, "ImportDirectoryBuildProps")
    ? []
    : collectMsbuildAutoImportFiles(csprojDir, "Directory.Build.props", boundary);
  const packagesPropsFiles = isAutoImportDisabledInCsproj(csprojCleaned, csprojTags, "ImportDirectoryPackagesProps")
    ? []
    : collectMsbuildAutoImportFiles(csprojDir, "Directory.Packages.props", boundary);
  const targetsFiles = isAutoImportDisabledInCsproj(csprojCleaned, csprojTags, "ImportDirectoryBuildTargets")
    ? []
    : collectMsbuildAutoImportFiles(csprojDir, "Directory.Build.targets", boundary);

  const state: PackageCollectState = {
    activeLiteralIds: new Map(),
    unconditionalLiteralIds: new Map(),
    hasDynamicOrConditionalInclude: false,
  };

  for (const file of propsFiles) {
    applyMsbuildFilePackageDeps(file.content, state);
  }
  for (const file of packagesPropsFiles) {
    applyMsbuildFilePackageDeps(file.content, state);
  }
  applyMsbuildFilePackageDeps(csprojCleaned, state, csprojTags);
  for (const file of targetsFiles) {
    applyMsbuildFilePackageDeps(file.content, state);
  }

  return {
    hasAnyDeclaredReference: state.activeLiteralIds.size > 0 || state.hasDynamicOrConditionalInclude,
    unconditionalPackageIds: [...state.unconditionalLiteralIds.values()],
  };
}

/** True when any discovered `.csproj` (or its MSBuild auto-imported
 *  `Directory.Build.props`, `Directory.Packages.props`, or
 *  `Directory.Build.targets`) declares an active NuGet package reference
 *  (`<PackageReference>`, `<GlobalPackageReference>`, or `<PackageDownload>`).
 *  Used by `ProjectPool` to disable Roslyn automatic NuGet restore so `c80`
 *  never triggers an implicit restore on NuGet-referencing workspaces. */
export function hasCSharpPackageReferences(projects: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const proj of projects) {
    const canonProj = canonicalRoot(proj);
    const key = pathKey(canonProj);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    if (collectCSharpPackageDependencies(canonProj).hasAnyDeclaredReference) {
      return true;
    }
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRealNugetAssetsFile(doc: Record<string, unknown>): boolean {
  if (isPlainRecord(doc.libraries)) {
    return true;
  }
  if (isPlainRecord(doc.projectFileDependencyGroups)) {
    return true;
  }
  if (isPlainRecord(doc.project) && isPlainRecord(doc.project.frameworks)) {
    return true;
  }
  return false;
}

function assetsDeclaresActiveDependencies(doc: Record<string, unknown>): boolean {
  const depGroups = doc.projectFileDependencyGroups;
  if (isPlainRecord(depGroups)) {
    for (const deps of Object.values(depGroups)) {
      if (Array.isArray(deps) && deps.some((d) => typeof d === "string" && d.trim().length > 0)) {
        return true;
      }
    }
  }
  const project = doc.project;
  if (isPlainRecord(project) && isPlainRecord(project.frameworks)) {
    for (const fw of Object.values(project.frameworks)) {
      if (isPlainRecord(fw) && isPlainRecord(fw.dependencies) && Object.keys(fw.dependencies).length > 0) {
        return true;
      }
    }
  }
  return false;
}

/** Collect every package ID recorded in a real `obj/project.assets.json`
 *  (lowercased) across `libraries`, `projectFileDependencyGroups`,
 *  `project.frameworks[*].dependencies`, and
 *  `project.frameworks[*].downloadDependencies[*].name`. */
function collectRecordedAssetPackageIds(doc: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();

  if (isPlainRecord(doc.libraries)) {
    for (const key of Object.keys(doc.libraries)) {
      const slash = key.indexOf("/");
      const id = (slash >= 0 ? key.slice(0, slash) : key).trim().toLowerCase();
      if (id.length > 0) {
        ids.add(id);
      }
    }
  }

  if (isPlainRecord(doc.projectFileDependencyGroups)) {
    for (const group of Object.values(doc.projectFileDependencyGroups)) {
      if (!Array.isArray(group)) {
        continue;
      }
      for (const entry of group) {
        if (typeof entry !== "string") {
          continue;
        }
        const token = entry.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        if (token.length > 0) {
          ids.add(token);
        }
      }
    }
  }

  if (isPlainRecord(doc.project) && isPlainRecord(doc.project.frameworks)) {
    for (const fw of Object.values(doc.project.frameworks)) {
      if (!isPlainRecord(fw)) {
        continue;
      }
      if (isPlainRecord(fw.dependencies)) {
        for (const depId of Object.keys(fw.dependencies)) {
          const id = depId.trim().toLowerCase();
          if (id.length > 0) {
            ids.add(id);
          }
        }
      }
      if (Array.isArray(fw.downloadDependencies)) {
        for (const dl of fw.downloadDependencies) {
          if (isPlainRecord(dl) && typeof dl.name === "string") {
            const id = dl.name.trim().toLowerCase();
            if (id.length > 0) {
              ids.add(id);
            }
          }
        }
      }
    }
  }

  return ids;
}

/** Inspect `obj/project.assets.json` for a NuGet-referencing `.csproj`.
 *
 *  Accepts real restored assets files (including warning-only `logs` and
 *  leading UTF-8 BOMs) as well as minimal synthetic fixtures (`{}` or
 *  `{"version": 3}`). Flags missing files, corrupt/non-object JSON, failed
 *  NuGet restores recording any `Error`-level `logs` entry (such as `NU1101`
 *  emitted when Roslyn or `dotnet restore` fails offline), real NuGet assets
 *  files whose `libraries` map is empty despite active declared dependencies,
 *  and stale real NuGet assets files missing any unconditional declared package
 *  ID (e.g. a `<PackageReference>` added after the last `dotnet restore`). */
function inspectProjectAssetsFile(
  assetsPath: string,
  unconditionalPackageIds: readonly string[],
): AssetsCheckOutcome {
  if (!fs.existsSync(assetsPath)) {
    return { kind: "missing" };
  }
  let raw: string;
  try {
    if (!fs.statSync(assetsPath).isFile()) {
      return { kind: "missing" };
    }
    raw = fs.readFileSync(assetsPath, "utf8");
  } catch {
    return { kind: "failed" };
  }
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (text.trim().length === 0) {
    return { kind: "failed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "failed" };
  }
  if (!isPlainRecord(parsed)) {
    return { kind: "failed" };
  }

  if (Array.isArray(parsed.logs)) {
    for (const entry of parsed.logs) {
      if (isPlainRecord(entry) && typeof entry.level === "string" && entry.level.trim().toLowerCase() === "error") {
        return { kind: "failed" };
      }
    }
  }

  if (
    isPlainRecord(parsed.libraries) &&
    Object.keys(parsed.libraries).length === 0 &&
    assetsDeclaresActiveDependencies(parsed)
  ) {
    return { kind: "failed" };
  }

  if (unconditionalPackageIds.length > 0 && isRealNugetAssetsFile(parsed)) {
    const recorded = collectRecordedAssetPackageIds(parsed);
    const missingPackages = unconditionalPackageIds.filter((id) => !recorded.has(id.toLowerCase()));
    if (missingPackages.length > 0) {
      return { kind: "stale", missingPackages };
    }
  }

  return { kind: "valid" };
}

/** Check NuGet restore health across `.csproj` files (including auto-imported
 *  `Directory.Build.props`, `Directory.Packages.props`, and
 *  `Directory.Build.targets`): a project declaring an active NuGet package
 *  reference whose sibling `obj/project.assets.json` is missing, failed, or
 *  stale (missing an unconditional package ID) is flagged unrestored. Zero-NuGet
 *  SDK projects without `obj/project.assets.json` stay clean. */
export function checkCSharpRestoreHealth(projects: readonly string[]): CSharpRestoreHealth {
  const unrestoredProjects: string[] = [];
  const seen = new Set<string>();
  const staleMissingSet = new Set<string>();
  const staleMissingList: string[] = [];
  let anyMissing = false;
  let anyFailed = false;
  let anyStale = false;

  for (const proj of projects) {
    const canonProj = canonicalRoot(proj);
    const key = pathKey(canonProj);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const deps = collectCSharpPackageDependencies(canonProj);
    if (!deps.hasAnyDeclaredReference) {
      continue;
    }
    const assetsPath = path.join(path.dirname(canonProj), "obj", "project.assets.json");
    const outcome = inspectProjectAssetsFile(assetsPath, deps.unconditionalPackageIds);
    if (outcome.kind !== "valid") {
      unrestoredProjects.push(canonProj);
      if (outcome.kind === "missing") {
        anyMissing = true;
      } else if (outcome.kind === "failed") {
        anyFailed = true;
      } else {
        anyStale = true;
        for (const pkg of outcome.missingPackages) {
          const pkgKey = pkg.toLowerCase();
          if (!staleMissingSet.has(pkgKey)) {
            staleMissingSet.add(pkgKey);
            staleMissingList.push(pkg);
          }
        }
      }
    }
  }

  if (unrestoredProjects.length === 0) {
    return { restored: true, unrestoredProjects: [] };
  }
  const names = unrestoredProjects.map((p) => path.basename(p)).join(", ");
  const missingPkgNote =
    staleMissingList.length > 0
      ? ` (missing ${staleMissingList.slice(0, 5).join(", ")}${staleMissingList.length > 5 ? ", ..." : ""})`
      : "";
  let detail: string;
  if (anyMissing && !anyFailed && !anyStale) {
    detail = "missing obj/project.assets.json";
  } else if (!anyMissing && anyFailed && !anyStale) {
    detail = "has failed obj/project.assets.json";
  } else if (!anyMissing && !anyFailed && anyStale) {
    detail = `has stale obj/project.assets.json${missingPkgNote}`;
  } else if (anyMissing && anyFailed && !anyStale) {
    detail = "missing or failed obj/project.assets.json";
  } else {
    const parts: string[] = [];
    if (anyMissing) parts.push("missing");
    if (anyFailed) parts.push("failed");
    if (anyStale) parts.push("stale");
    detail = `has ${parts.join("/")} obj/project.assets.json${missingPkgNote}`;
  }
  return {
    restored: false,
    unrestoredProjects,
    warning: `roslyn-unrestored-project: ${names} ${detail} (run \`dotnet restore\`)`,
  };
}

/** Discover the C# workspace enclosing `targetFile ?? projectRoot` and evaluate
 *  its NuGet restore health. Returns a clean restored verdict when no `.csproj`
 *  files exist or none declare `<PackageReference>`. */
export function csharpRestoreHealthFor(
  projectRoot: string,
  targetFile?: string,
): CSharpRestoreHealth {
  const ws =
    (targetFile !== undefined ? discoverCSharpWorkspace(targetFile, projectRoot) : undefined) ??
    discoverCSharpWorkspace(projectRoot, projectRoot);
  if (ws === undefined || ws.projects.length === 0) {
    return { restored: true, unrestoredProjects: [] };
  }
  return checkCSharpRestoreHealth(ws.projects);
}

/** Return `meta.warnings` entries for C# queries when any `.csproj` declaring
 *  `<PackageReference>` is missing `obj/project.assets.json`. */
export function csharpWarningsFor(
  languageId: string,
  projectRoot: string,
  targetFile?: string,
): string[] {
  if (languageId !== "csharp") {
    return [];
  }
  const health = csharpRestoreHealthFor(projectRoot, targetFile);
  return !health.restored && health.warning !== undefined ? [health.warning] : [];
}

/** True when a daemon/extractor error indicates a missing language server or
 *  toolchain binary (including explicit `code === "toolchain-missing"`). */
export function isToolchainMissingError(err: unknown, message: string, errorCode?: string): boolean {
  if (errorCode === "toolchain-missing") {
    return true;
  }
  if (err !== null && typeof err === "object" && (err as { code?: unknown }).code === "toolchain-missing") {
    return true;
  }
  return /ENOENT|not installed|could not start|not found on PATH|C80_ROSLYN_BIN|C80_ROSLYN_DLL|roslyn-language-server|Roslyn Language Server was not found/i.test(
    message,
  );
}
