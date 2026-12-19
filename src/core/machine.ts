// Probe v2: everything the model catalogue gates on, read once. GPU name,
// compute capability, driver and VRAM come from one nvidia-smi query; RAM, glibc,
// the Apple chip, free disk at the store and the remote host name come from
// their own sources. Same discipline as `probeHardware` (hardware.ts): parsing is
// pure, every spawn goes through an injectable runner, and nothing here throws.
// A failing source leaves its field absent. The old probe stays for the old flow.
// Contract: session-v97/m1-surface.md §1, docs/architecture/hardware-tiers.md.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DEFAULT_PROBE_TIMEOUT_MS, probeCommandRunner } from "./hardware";
import type { ProbeCommandFn } from "./hardware";

export interface GpuInfo {
  /** As nvidia-smi reports it: "NVIDIA GeForce RTX 5080". */
  name: string;
  /** From "12.0". */
  computeCap: { major: number; minor: number };
  /** "580.95.05". */
  driverVersion: string;
  /** memory.total in MiB. */
  vramMB: number;
}

export interface Machine {
  /** process.platform value. */
  platform: string;
  /** process.arch value. Under Rosetta 2 an Apple Silicon Mac reports "x64"
   *  here; `unifiedMemory` sees through it (see `platformKey`). */
  arch: string;
  /** The largest-VRAM NVIDIA device. Absent = none, or the query failed. */
  gpu?: GpuInfo;
  /** Why `gpu` is absent on a platform that could have one: "spawn-failed",
   *  "exit-<code>" or "unparseable". */
  gpuFailure?: string;
  /** Total system RAM in MiB (the unified pool on Apple Silicon). */
  ramMB?: number;
  /** "2.39". Linux only; absent elsewhere or when unknown (musl, old Node). */
  glibc?: string;
  /** "Apple M4 Pro". Apple Silicon only. */
  appleChip?: string;
  /** Apple Silicon: the GPU draws on system RAM. */
  unifiedMemory: boolean;
  /** Free space at the store dir, in MiB. */
  freeDiskMB?: number;
  /** vscode.env.remoteName, passed in. Absent = the extension host is local. */
  remoteName?: string;
}

const GPU_QUERY_ARGS = [
  "--query-gpu=name,compute_cap,driver_version,memory.total",
  "--format=csv,noheader,nounits",
];

const BYTES_PER_MB = 1048576;

/** One CSV line per device. A line that does not yield all four fields, or
 *  carries `[N/A]` in any of them, is skipped, never thrown on: permission noise
 *  and driver chatter land here on real boxes. */
export function parseGpuQuery(stdout: string): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  for (const raw of stdout.split("\n")) {
    const fields = raw.split(",").map((f) => f.trim());
    if (fields.length !== 4) {
      continue;
    }
    const [name, cap, driver, mem] = fields;
    if (name === "" || fields.some((f) => f.includes("N/A"))) {
      continue;
    }
    const capMatch = /^(\d+)\.(\d+)$/.exec(cap);
    if (!capMatch || !/^\d+(\.\d+)*$/.test(driver) || !/^\d+$/.test(mem)) {
      continue;
    }
    const vramMB = Number(mem);
    if (vramMB <= 0) {
      continue;
    }
    gpus.push({
      name,
      computeCap: { major: Number(capMatch[1]), minor: Number(capMatch[2]) },
      driverVersion: driver,
      vramMB,
    });
  }
  return gpus;
}

/** `process.report.getReport().header.glibcVersionRuntime`, when it is a dotted
 *  version. Anything else (musl, a report without a header) is unknown. */
export function parseGlibc(report: unknown): string | undefined {
  if (typeof report !== "object" || report === null) {
    return undefined;
  }
  const header = (report as { header?: unknown }).header;
  if (typeof header !== "object" || header === null) {
    return undefined;
  }
  const v = (header as { glibcVersionRuntime?: unknown }).glibcVersionRuntime;
  return typeof v === "string" && /^\d+(\.\d+)+$/.test(v.trim()) ? v.trim() : undefined;
}

/** Dotted numeric compare: "580.95.05" vs "580" is 1. Missing parts are 0, and a
 *  part that is not a number reads as 0. Returns -1, 0 or 1. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = Number.parseInt(pa[i] ?? "0", 10);
    const y = Number.parseInt(pb[i] ?? "0", 10);
    const xv = Number.isFinite(x) ? x : 0;
    const yv = Number.isFinite(y) ? y : 0;
    if (xv !== yv) {
      return xv < yv ? -1 : 1;
    }
  }
  return 0;
}

/** The key catalogue rows gate on: `${platform}-${arch}`, except that an Apple
 *  Silicon Mac is always "darwin-arm64". `process.arch` is the PROCESS arch, and
 *  the x64 build of VS Code under Rosetta 2 reports "x64" on an M-series Mac
 *  (hardware-tiers.md, the Rosetta lesson). */
export function platformKey(m: Pick<Machine, "platform" | "arch" | "unifiedMemory">): string {
  if (m.platform === "darwin" && m.unifiedMemory) {
    return "darwin-arm64";
  }
  return `${m.platform}-${m.arch}`;
}

/** Where the content-addressed store lives (goal M2): `COLUMN80_STORE_DIR`, else
 *  the per-user data dir for this OS. Pure over its inputs. */
export function defaultStoreDir(
  platform: string,
  env: Record<string, string | undefined>,
  home: string,
): string {
  const override = env.COLUMN80_STORE_DIR;
  if (override !== undefined && override !== "") {
    return override;
  }
  if (platform === "win32") {
    const base = env.LOCALAPPDATA && env.LOCALAPPDATA !== "" ? env.LOCALAPPDATA : path.win32.join(home, "AppData", "Local");
    return path.win32.join(base, "column80", "store");
  }
  if (platform === "darwin") {
    return path.posix.join(home, "Library", "Application Support", "column80", "store");
  }
  const xdg = env.XDG_DATA_HOME && env.XDG_DATA_HOME !== "" ? env.XDG_DATA_HOME : path.posix.join(home, ".local", "share");
  return path.posix.join(xdg, "column80", "store");
}

/** statfs at the nearest existing ancestor: the store dir usually does not exist
 *  before the first download, and the filesystem it will land on is the one that
 *  matters. */
async function statfsFreeBytes(dir: string): Promise<number> {
  let current = path.resolve(dir);
  for (;;) {
    try {
      const s = await fs.promises.statfs(current);
      return Number(s.bavail) * Number(s.bsize);
    } catch (err) {
      const parent = path.dirname(current);
      if (parent === current) {
        throw err;
      }
      current = parent;
    }
  }
}

export interface ProbeMachineOptions {
  /** nvidia-smi and sysctl go through it. Default: the real spawn with a kill
   *  after `timeoutMs`. */
  runCommand?: ProbeCommandFn;
  totalMemBytes?: () => number;
  platformInfo?: () => { platform: string; arch: string };
  /** Default process.report.getReport(). */
  processReport?: () => unknown;
  /** Default fs.statfs at the nearest existing ancestor of `dir`. */
  freeDiskBytes?: (dir: string) => Promise<number>;
  /** Default `defaultStoreDir` for this platform. */
  storeDir?: string;
  remoteName?: string;
  /** Kill a default-runner spawn after this long. Ignored for an injected runner. */
  timeoutMs?: number;
  log?: (line: string) => void;
}

async function readGpu(run: ProbeCommandFn): Promise<{ gpu?: GpuInfo; gpuFailure?: string }> {
  try {
    const result = await run("nvidia-smi", GPU_QUERY_ARGS);
    if (result.exitCode !== 0) {
      return { gpuFailure: `exit-${result.exitCode}` };
    }
    const gpus = parseGpuQuery(result.stdout);
    if (gpus.length === 0) {
      return { gpuFailure: "unparseable" };
    }
    // Both models target one device, so the largest is the honest capacity.
    const gpu = gpus.reduce((best, g) => (g.vramMB > best.vramMB ? g : best));
    return { gpu };
  } catch {
    return { gpuFailure: "spawn-failed" };
  }
}

async function sysctl(run: ProbeCommandFn, key: string): Promise<string | undefined> {
  try {
    const result = await run("sysctl", ["-n", key]);
    const out = result.stdout.trim();
    return result.exitCode === 0 && out !== "" ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Never rejects. Emits one `[setup] machine: …` line. */
export async function probeMachine(opts?: ProbeMachineOptions): Promise<Machine> {
  let platform: string = process.platform;
  let arch: string = process.arch;
  try {
    if (opts?.platformInfo) {
      const info = opts.platformInfo();
      platform = info.platform;
      arch = info.arch;
    }
  } catch {
    // Fall back to this process's own values.
  }
  const run = opts?.runCommand ?? probeCommandRunner(opts?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);

  let unifiedMemory = false;
  let appleChip: string | undefined;
  if (platform === "darwin") {
    unifiedMemory = arch === "arm64" || (await sysctl(run, "hw.optional.arm64")) === "1";
    if (unifiedMemory) {
      appleChip = await sysctl(run, "machdep.cpu.brand_string");
    }
  }

  // No Mac has had a CUDA driver since 2017; asking would only add a spawn.
  const gpuRead = platform === "darwin" ? {} : await readGpu(run);

  let ramMB: number | undefined;
  try {
    const bytes = (opts?.totalMemBytes ?? os.totalmem)();
    if (Number.isFinite(bytes) && bytes > 0) {
      ramMB = Math.floor(bytes / BYTES_PER_MB);
    }
  } catch {
    ramMB = undefined;
  }

  let glibc: string | undefined;
  if (platform === "linux") {
    try {
      const report = opts?.processReport ? opts.processReport() : process.report?.getReport();
      glibc = parseGlibc(report);
    } catch {
      glibc = undefined;
    }
  }

  let freeDiskMB: number | undefined;
  try {
    const dir = opts?.storeDir ?? defaultStoreDir(platform, process.env, os.homedir());
    const bytes = await (opts?.freeDiskBytes ?? statfsFreeBytes)(dir);
    if (Number.isFinite(bytes) && bytes >= 0) {
      freeDiskMB = Math.floor(bytes / BYTES_PER_MB);
    }
  } catch {
    freeDiskMB = undefined;
  }

  const remoteName = opts?.remoteName !== undefined && opts.remoteName !== "" ? opts.remoteName : undefined;

  // Absent fields are key-absent, never value-undefined (deepStrictEqual tells
  // the two apart; probeHardware pins the same shape).
  const machine: Machine = {
    platform,
    arch,
    ...(gpuRead.gpu ? { gpu: gpuRead.gpu } : {}),
    ...(gpuRead.gpuFailure ? { gpuFailure: gpuRead.gpuFailure } : {}),
    ...(ramMB !== undefined ? { ramMB } : {}),
    ...(glibc !== undefined ? { glibc } : {}),
    ...(appleChip !== undefined ? { appleChip } : {}),
    unifiedMemory,
    ...(freeDiskMB !== undefined ? { freeDiskMB } : {}),
    ...(remoteName !== undefined ? { remoteName } : {}),
  };

  if (opts?.log) {
    try {
      const facts = [
        machine.gpu
          ? `gpu="${machine.gpu.name}" cc=${machine.gpu.computeCap.major}.${machine.gpu.computeCap.minor} driver=${machine.gpu.driverVersion} vram=${machine.gpu.vramMB}`
          : `gpu=none${machine.gpuFailure ? ` (${machine.gpuFailure})` : ""}`,
        `ram=${machine.ramMB ?? "-"}`,
        `glibc=${machine.glibc ?? "-"}`,
        `disk-free=${machine.freeDiskMB ?? "-"}`,
        `platform=${platformKey(machine)}`,
        ...(machine.appleChip ? [`chip="${machine.appleChip}"`] : []),
        ...(machine.remoteName ? [`remote=${machine.remoteName}`] : []),
      ];
      opts.log(`[setup] machine: ${machineSummary(machine)} | ${facts.join(" ")}`);
    } catch {
      // A failing logger is not a failing probe.
    }
  }
  return machine;
}

function gb(mb: number): number {
  return Math.round(mb / 1024);
}

function osName(platform: string): string {
  switch (platform) {
    case "linux":
      return "Linux";
    case "win32":
      return "Windows";
    case "darwin":
      return "macOS";
    default:
      return platform;
  }
}

/** "NVIDIA GeForce RTX 5080" -> "RTX 5080". */
export function shortGpuName(name: string): string {
  return name.replace(/^NVIDIA\s+/i, "").replace(/^GeForce\s+/i, "").trim() || name;
}

/** One line: "RTX 5080 · 16 GB · driver 580.95 · 64 GB RAM · Linux". */
export function machineSummary(m: Machine): string {
  const parts: string[] = [];
  if (m.gpu) {
    parts.push(shortGpuName(m.gpu.name));
    parts.push(`${gb(m.gpu.vramMB)} GB`);
    parts.push(`driver ${m.gpu.driverVersion.split(".").slice(0, 2).join(".")}`);
  } else if (m.unifiedMemory) {
    parts.push(m.appleChip ?? "Apple Silicon");
  } else {
    parts.push("no NVIDIA GPU found");
  }
  if (m.ramMB !== undefined) {
    parts.push(m.unifiedMemory ? `${gb(m.ramMB)} GB unified memory` : `${gb(m.ramMB)} GB RAM`);
  }
  parts.push(osName(m.platform));
  return parts.join(" · ");
}
