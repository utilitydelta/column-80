/**
 * Pure TypeScript `tsconfig.json` reference graph helpers shared by
 * `ProjectPool` (solution root promotion), `TsWorker` (multi-config startup),
 * and `DiskSync` (manifest invalidation).
 */
import * as fs from "fs";
import * as path from "path";
import { canonicalRoot } from "./paths";

export interface TsProjectSpec {
  projectRoot: string;
  configPath?: string;
}

interface TsConfigMeta {
  isSolutionShell: boolean;
  references: string[];
}

const MAX_REF_VISITS = 256;
const MAX_EXTENDS_DEPTH = 16;
const MAX_EXTENDS_VISITS = 64;

interface ParsedTsConfig {
  files?: unknown;
  include?: unknown;
  extends?: unknown;
  references?: Array<{ path?: unknown }>;
}

/** Strip a leading UTF-8 BOM, `//`, `/* ... *\/`, and trailing commas from JSONC
 *  without corrupting slashes or commas inside double-quoted string literals. */
function stripJsonc(raw: string): string {
  if (raw.charCodeAt(0) === 0xfeff) {
    raw = raw.slice(1);
  }
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') {
      out += ch;
      i++;
      while (i < raw.length) {
        const c = raw[i];
        out += c;
        i++;
        if (c === "\\" && i < raw.length) {
          out += raw[i];
          i++;
          continue;
        }
        if (c === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      const nl = raw.indexOf("\n", i + 2);
      if (nl < 0) {
        break;
      }
      out += "\n";
      i = nl + 1;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const close = raw.indexOf("*/", i + 2);
      i = close < 0 ? raw.length : close + 2;
      continue;
    }
    out += ch;
    i++;
  }
  // Strip trailing commas outside strings: safe because a comma followed only by
  // whitespace and `}`/`]` cannot occur inside valid JSON structure except as trailing comma.
  let cleaned = "";
  i = 0;
  while (i < out.length) {
    const ch = out[i];
    if (ch === '"') {
      cleaned += ch;
      i++;
      while (i < out.length) {
        const c = out[i];
        cleaned += c;
        i++;
        if (c === "\\" && i < out.length) {
          cleaned += out[i];
          i++;
          continue;
        }
        if (c === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && (out[j] === " " || out[j] === "\t" || out[j] === "\r" || out[j] === "\n")) {
        j++;
      }
      if (out[j] === "}" || out[j] === "]") {
        i++;
        continue;
      }
    }
    cleaned += ch;
    i++;
  }
  return cleaned;
}

/** Resolve one `{ path }` entry in `references` relative to `fromConfigPath`
 *  into a canonical config file path (preserving sibling `tsconfig.*.json`
 *  names rather than collapsing to their parent directory). */
export function resolveTsConfigRefPath(fromConfigPath: string, refPath: string): string {
  const abs = path.resolve(path.dirname(fromConfigPath), refPath);
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      return canonicalRoot(path.join(abs, "tsconfig.json"));
    }
    return canonicalRoot(abs);
  } catch {
    return canonicalRoot(abs.toLowerCase().endsWith(".json") ? abs : path.join(abs, "tsconfig.json"));
  }
}

function readParsedTsConfig(configPath: string): ParsedTsConfig | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: ParsedTsConfig;
  try {
    parsed = JSON.parse(stripJsonc(raw)) as ParsedTsConfig;
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") {
    return undefined;
  }
  return parsed;
}

/** Resolve one relative `extends` entry (`./...` or `../...`) to an existing
 *  canonical config file path. Bare package specifiers return `undefined`. */
function resolveRelativeExtendsPath(fromConfigPath: string, spec: string): string | undefined {
  if (
    !spec.startsWith("./") &&
    !spec.startsWith("../") &&
    spec !== "." &&
    spec !== ".." &&
    !path.isAbsolute(spec)
  ) {
    return undefined;
  }
  const abs = path.resolve(path.dirname(fromConfigPath), spec);
  const candidates = abs.toLowerCase().endsWith(".json")
    ? [abs]
    : [abs, `${abs}.json`, path.join(abs, "tsconfig.json")];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return canonicalRoot(candidate);
      }
    } catch {
      // try next candidate
    }
  }
  return undefined;
}

/** Resolve effective `include` inherited through relative `extends` (`string`
 *  or TS 5.0+ `string[]`) when the child omits `include`. Later entries in an
 *  `extends` array override earlier ones; nearer bases override farther bases. */
function resolveInheritedInclude(
  configPath: string,
  parsed: ParsedTsConfig,
  chainVisited: Set<string>,
  depth: number,
  budget: { remaining: number },
): unknown {
  if (parsed.include !== undefined) {
    return parsed.include;
  }
  if (parsed.extends === undefined || depth >= MAX_EXTENDS_DEPTH || budget.remaining <= 0) {
    return undefined;
  }
  const specs =
    typeof parsed.extends === "string"
      ? [parsed.extends]
      : Array.isArray(parsed.extends)
        ? parsed.extends.filter((s): s is string => typeof s === "string")
        : [];
  for (let i = specs.length - 1; i >= 0; i--) {
    if (budget.remaining <= 0) {
      break;
    }
    const basePath = resolveRelativeExtendsPath(configPath, specs[i]);
    if (basePath === undefined || chainVisited.has(basePath)) {
      continue;
    }
    budget.remaining -= 1;
    const baseParsed = readParsedTsConfig(basePath);
    if (baseParsed === undefined) {
      continue;
    }
    chainVisited.add(basePath);
    const inherited = resolveInheritedInclude(basePath, baseParsed, chainVisited, depth + 1, budget);
    chainVisited.delete(basePath);
    if (inherited !== undefined) {
      return inherited;
    }
  }
  return undefined;
}

function readTsConfigMeta(configPath: string): TsConfigMeta | undefined {
  const parsed = readParsedTsConfig(configPath);
  if (parsed === undefined) {
    return undefined;
  }
  const refs = Array.isArray(parsed.references) ? parsed.references : [];
  const references: string[] = [];
  for (const ref of refs) {
    if (ref !== null && typeof ref === "object" && typeof ref.path === "string" && ref.path.length > 0) {
      references.push(resolveTsConfigRefPath(configPath, ref.path));
    }
  }
  // Only a file-less solution shell (`files: []`, no effective non-empty
  // `include` on the file or inherited via `extends`, plus `references`) is
  // omitted. An explicit `"include": []` overrides any base `include`.
  const hasEmptyFilesWithRefs =
    references.length > 0 && Array.isArray(parsed.files) && parsed.files.length === 0;
  let effectiveInclude = parsed.include;
  if (hasEmptyFilesWithRefs && effectiveInclude === undefined && parsed.extends !== undefined) {
    const canon = canonicalRoot(configPath);
    effectiveInclude = resolveInheritedInclude(canon, parsed, new Set<string>([canon]), 0, {
      remaining: MAX_EXTENDS_VISITS,
    });
  }
  const isSolutionShell =
    hasEmptyFilesWithRefs && !(Array.isArray(effectiveInclude) && effectiveInclude.length > 0);
  return { isSolutionShell, references };
}

/** Every `(projectRoot, configPath)` unit `TsWorker` should start for
 *  `projectRoot`, deduplicated by canonical config file path so sibling
 *  `tsconfig.app.json` / `tsconfig.test.json` files stay distinct. */
export function tsProjectSpecsFor(projectRoot: string): TsProjectSpec[] {
  const seen = new Set<string>();
  const out: TsProjectSpec[] = [];

  const visit = (configOrDir: string, isRef: boolean): void => {
    if (seen.size >= MAX_REF_VISITS) {
      return;
    }
    let configPath: string;
    let dir: string;
    try {
      const st = fs.statSync(configOrDir);
      if (st.isFile()) {
        configPath = canonicalRoot(configOrDir);
        dir = path.dirname(configPath);
      } else {
        dir = canonicalRoot(configOrDir);
        configPath = path.join(dir, "tsconfig.json");
      }
    } catch {
      if (configOrDir.toLowerCase().endsWith(".json")) {
        configPath = canonicalRoot(configOrDir);
        dir = path.dirname(configPath);
      } else {
        dir = canonicalRoot(configOrDir);
        configPath = path.join(dir, "tsconfig.json");
      }
    }

    if (seen.has(configPath)) {
      return;
    }
    seen.add(configPath);

    if (!fs.existsSync(configPath)) {
      // Missing root tsconfig (plain JS / jsconfig.json) starts with default
      // options; a missing EXPLICIT reference keeps `configPath` so startup
      // records the failure honestly rather than hiding it.
      out.push(isRef ? { projectRoot: dir, configPath } : { projectRoot: dir });
      return;
    }

    const meta = readTsConfigMeta(configPath);
    if (meta === undefined) {
      // Malformed JSON still enters `out` so TsLsExtractor rejects it with TsConfigError.
      out.push({ projectRoot: dir, configPath });
      return;
    }
    if (!meta.isSolutionShell) {
      out.push({ projectRoot: dir, configPath });
    }
    for (const refConfig of meta.references) {
      visit(refConfig, true);
    }
  };

  visit(projectRoot, false);
  return out;
}

/** True iff `ancestorConfigPath` declares `references` that transitively reach
 *  `leafConfigPath` or a sibling `tsconfig.*.json` in `leafConfigPath`'s
 *  directory (bounded cycle-safe walk). */
export function tsconfigReferencesLeaf(ancestorConfigPath: string, leafConfigPath: string): boolean {
  const start = canonicalRoot(ancestorConfigPath);
  const target = canonicalRoot(leafConfigPath);
  if (start === target) {
    return false;
  }
  const leafDir = canonicalRoot(path.dirname(target));
  const visited = new Set<string>([start]);
  const queue: string[] = [start];
  while (queue.length > 0 && visited.size < MAX_REF_VISITS) {
    const current = queue.shift()!;
    const meta = readTsConfigMeta(current);
    if (meta === undefined) {
      continue;
    }
    for (const ref of meta.references) {
      if (ref === target || canonicalRoot(path.dirname(ref)) === leafDir) {
        return true;
      }
      if (!visited.has(ref)) {
        visited.add(ref);
        queue.push(ref);
      }
    }
  }
  return false;
}

/** Collect `tsconfig.json` (plus any transitively referenced tsconfig files, or
 *  `jsconfig.json` when absent) for manifest change detection in `DiskSync`. */
export function collectTsManifestFiles(projectRoot: string): string[] {
  const root = canonicalRoot(projectRoot);
  const rootTs = path.join(root, "tsconfig.json");
  if (!fs.existsSync(rootTs)) {
    const rootJs = path.join(root, "jsconfig.json");
    return fs.existsSync(rootJs) ? [rootJs] : [rootTs];
  }
  const visited = new Set<string>([rootTs]);
  const queue: string[] = [rootTs];
  while (queue.length > 0 && visited.size < 128) {
    const current = queue.shift()!;
    const meta = readTsConfigMeta(current);
    if (meta === undefined) {
      continue;
    }
    for (const ref of meta.references) {
      if (!visited.has(ref)) {
        visited.add(ref);
        queue.push(ref);
      }
    }
  }
  return [...visited];
}
