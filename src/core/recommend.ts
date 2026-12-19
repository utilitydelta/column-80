// The recommender: filter the catalogue by this machine's gates, sort by curated
// order, and price autocomplete. It makes no judgement the catalogue did not
// author: rows carry `rank` and `why`; this file only applies gates and the J2
// rule. Pure and total: it never throws and never returns an option that fails a
// gate. Contract: session-v97/m1-surface.md §3 and amendments A1, A5, A6.

import { CATALOGUE, LLAMA_CPP_RELEASE, driverFloor, rowForPlatform } from "./catalogue";
import type { CatalogueRow } from "./catalogue";
import { compareVersions, machineSummary, platformKey } from "./machine";
import type { Machine } from "./machine";

/** Autocomplete "fits" only if it costs generation less than this fraction of
 *  its tok/s. A ratifiable default (goal G9): one constant. */
export const J2_COST_THRESHOLD = 0.15;
/** ...and leaves generation at least this much context. */
export const J2_MIN_CTX = 16384;

/** Platform keys where "Set it up for me" may run the managed runtime: only
 *  where a live J1 with a working spill check has passed (goal Invariant 6).
 *  win32-x64 (human decision 2026-12-19): its spill check is the device's VRAM
 *  total plus a speed floor (verify.ts), since WDDM hides per-process VRAM; its
 *  live J1 is the human's F5 run on the reference RTX 5080. */
export const MANAGED_AUTOMATION: Readonly<Record<string, boolean>> = { "linux-x64": true, "win32-x64": true };

/** The managed llama-server installer (session-v97 M2c). With it, a managed
 *  llama-server option whose `setUp` is "automatic" offers "Set it up for me";
 *  false puts every managed option back on "Show me the steps". */
export const MANAGED_INSTALLER_BUILT = true;

/** Reported RAM sits a few percent under nominal (a 64 GB box reports about
 *  60 GiB), so a RAM gate passes at this fraction of its nominal figure. A
 *  ratifiable default. */
export const RAM_REPORTING_SLACK = 0.95;

/** An unreadable free-disk figure passes the disk gate: the download checks the
 *  disk again before it starts (goal M2), so refusing here would only hide a
 *  working option. A ratifiable default. */
export const UNKNOWN_DISK_PASSES = true;

export interface AutocompleteCost {
  fits: boolean;
  tokSWithout?: number;
  tokSWith?: number;
  costFraction?: number;
  ctxWithout: number;
  ctxWith?: number;
}

export interface Option {
  row: CatalogueRow;
  /** This option runs FIM beside generation. */
  autocomplete: boolean;
  /** Measured gen tok/s for THIS option. Undefined for an estimate. */
  tokS?: number;
  ctx: number;
  /** The row is UNMEASURED. */
  estimate: boolean;
  setUp: "automatic" | "steps";
  label: string;
}

export interface Exclusion {
  rowId: string;
  /** One plain sentence naming the first failing gate. */
  reason: string;
}

export interface Recommendation {
  summary: string;
  /** Best first. */
  options: Option[];
  excluded: Exclusion[];
  /** Present when the leading row's autocomplete has a real price. */
  j2?: { without: Option; with: Option };
  /** Present when the extension host is remote. */
  remote?: string;
}

/** The J2 rule (A6). Known tok/s both ways: fits iff the cost is strictly under
 *  J2_COST_THRESHOLD and the FIM context is at least J2_MIN_CTX. Unknown tok/s:
 *  fits iff the FIM context is at least J2_MIN_CTX. No FIM variant: never. */
export function autocompleteCost(row: CatalogueRow): AutocompleteCost {
  const tokSWithout = row.measured?.tokS;
  const base: AutocompleteCost = {
    fits: false,
    ...(tokSWithout !== undefined ? { tokSWithout } : {}),
    ctxWithout: row.ctx,
  };
  if (!row.fim) {
    return base;
  }
  const tokSWith = row.fim.tokS;
  const ctxWith = row.fim.ctx;
  const ctxOk = ctxWith >= J2_MIN_CTX;
  if (tokSWithout !== undefined && tokSWith !== undefined && tokSWithout > 0) {
    const costFraction = (tokSWithout - tokSWith) / tokSWithout;
    return { ...base, tokSWith, costFraction, ctxWith, fits: costFraction < J2_COST_THRESHOLD && ctxOk };
  }
  return { ...base, ...(tokSWith !== undefined ? { tokSWith } : {}), ctxWith, fits: ctxOk };
}

function gbOf(mb: number): number {
  return Math.round(mb / 1024);
}

function needsNvidia(row: CatalogueRow): boolean {
  const g = row.gates;
  return g.computeCap !== undefined || g.minDriver !== undefined || g.minVramMB !== undefined || (g.blockedDrivers?.length ?? 0) > 0;
}

/** The first failing gate in A5 order (platform is checked by the caller):
 *  compute cap, driver floor/blocklist, glibc, VRAM, RAM, disk. Undefined = passes. */
export function firstFailingGate(row: CatalogueRow, m: Machine): string | undefined {
  const g = row.gates;
  const key = platformKey(m);
  const gpu = m.gpu;
  if (needsNvidia(row) && !gpu) {
    return `needs an NVIDIA GPU; none was found${m.gpuFailure ? ` (the probe said ${m.gpuFailure})` : ""}`;
  }
  if (g.computeCap && gpu) {
    const cc = `${gpu.computeCap.major}.${gpu.computeCap.minor}`;
    const tooLow = compareVersions(cc, g.computeCap.min) < 0;
    const tooHigh = g.computeCap.max !== undefined && compareVersions(cc, g.computeCap.max) > 0;
    if (tooLow || tooHigh) {
      const minMajor = g.computeCap.min.split(".")[0];
      const sameMajor = g.computeCap.max !== undefined && g.computeCap.max.split(".")[0] === minMajor;
      if (minMajor === "12" && sameMajor) {
        return `needs an RTX 50-series GPU (compute 12.x); this is ${cc}`;
      }
      const range = g.computeCap.max ? `${g.computeCap.min} to ${g.computeCap.max}` : `${g.computeCap.min} or newer`;
      return `needs GPU compute capability ${range}; this is ${cc}`;
    }
  }
  // The pinned llama.cpp build has its own architecture floor (the Windows CUDA
  // 13.5 archive carries no code for older GPUs); it is part of the compute step.
  const buildCap = row.runtime === "llama-server" ? LLAMA_CPP_RELEASE.builds[key]?.minComputeCap : undefined;
  if (buildCap && gpu) {
    const cc = `${gpu.computeCap.major}.${gpu.computeCap.minor}`;
    if (compareVersions(cc, buildCap) < 0) {
      return `needs GPU compute capability ${buildCap} or newer for the llama.cpp ${LLAMA_CPP_RELEASE.tag} build on this platform; this is ${cc}`;
    }
  }
  const floor = driverFloor(row, key);
  if (floor && gpu && compareVersions(gpu.driverVersion, floor) < 0) {
    return `needs NVIDIA driver ${floor} or newer; this one is ${gpu.driverVersion}`;
  }
  if (g.blockedDrivers && gpu) {
    for (const b of g.blockedDrivers) {
      if (b.platforms && !b.platforms.includes(key)) {
        continue;
      }
      if (compareVersions(gpu.driverVersion, b.from) >= 0 && compareVersions(gpu.driverVersion, b.below) < 0) {
        return `NVIDIA driver ${gpu.driverVersion} is in a range this runtime cannot use (${b.why}); update to ${b.below} or newer`;
      }
    }
  }
  if (g.minGlibc && m.platform === "linux") {
    if (m.glibc === undefined) {
      return `needs glibc ${g.minGlibc} or newer (Ubuntu 24.04 or later), and this system's glibc could not be read`;
    }
    if (compareVersions(m.glibc, g.minGlibc) < 0) {
      return `needs glibc ${g.minGlibc} or newer (Ubuntu 24.04 or later); this system has ${m.glibc}`;
    }
  }
  if (g.minVramMB !== undefined && gpu && gpu.vramMB < g.minVramMB) {
    return `needs about ${gbOf(g.minVramMB)} GB of VRAM or more; this GPU has ${gbOf(gpu.vramMB)} GB`;
  }
  if (g.maxVramMB !== undefined && gpu && gpu.vramMB > g.maxVramMB) {
    return `is sized for GPUs with up to ${gbOf(g.maxVramMB)} GB of VRAM; this GPU has ${gbOf(gpu.vramMB)} GB, and a row for its size is offered instead where one exists`;
  }
  if (g.minRamGB !== undefined) {
    const what = m.unifiedMemory ? "unified memory" : "system RAM";
    if (m.ramMB === undefined) {
      return `needs ${g.minRamGB} GB of ${what}, and this machine's could not be read`;
    }
    if (m.ramMB < g.minRamGB * 1024 * RAM_REPORTING_SLACK) {
      return `needs ${g.minRamGB} GB of ${what}; this machine has ${gbOf(m.ramMB)} GB`;
    }
  }
  if (m.freeDiskMB === undefined && !UNKNOWN_DISK_PASSES) {
    return `needs about ${g.minDiskGB} GB of free disk, and the free space could not be read`;
  }
  if (m.freeDiskMB !== undefined && m.freeDiskMB < g.minDiskGB * 1024) {
    return `needs about ${g.minDiskGB} GB of free disk; ${gbOf(m.freeDiskMB)} GB is free where it would go`;
  }
  return undefined;
}

// G2: the group is runtime trust, not measurement. `rank` is the intelligence
// order (G1), so a smarter unmeasured row leads a measured weaker one it sits
// beside; only a row whose runtime awaits its live check waits behind.
function sortGroup(row: CatalogueRow): number {
  return row.awaitingLiveCheck ? 1 : 0;
}

function speedText(tokS: number | undefined): string {
  return tokS !== undefined ? `${tokS} tok/s` : "speed not measured (estimate)";
}

function ctxText(ctx: number): string {
  return `${Math.round(ctx / 1024)}K window`;
}

function makeOption(row: CatalogueRow, autocomplete: boolean, setUp: Option["setUp"], paired: boolean): Option {
  const estimate = row.measured === undefined;
  const tokS = estimate ? undefined : autocomplete ? row.fim?.tokS : row.measured?.tokS;
  const ctx = autocomplete && row.fim ? row.fim.ctx : row.ctx;
  let label: string;
  if (autocomplete) {
    label = `${row.name} + autocomplete — ${speedText(tokS)}`;
    if (paired && ctx < row.ctx) {
      label += `, ${ctxText(ctx)}`;
    }
  } else {
    label = `${row.name} — ${speedText(tokS)}, no autocomplete`;
  }
  if (row.awaitingLiveCheck) {
    label += " (not yet verified on this machine type)";
  }
  return {
    row,
    autocomplete,
    ...(tokS !== undefined ? { tokS } : {}),
    ctx,
    estimate,
    setUp,
    label,
  };
}

/** F15: the option for `row` with or without autocomplete, whether or not
 *  recommend() listed that half on this machine (where autocomplete fits, only
 *  the autocomplete half is listed, and a managed setup must still be able to
 *  turn it off). Undefined for autocomplete on a row without a FIM model. */
export function optionFor(row: CatalogueRow, autocomplete: boolean, setUp: Option["setUp"]): Option | undefined {
  if (autocomplete && !row.fim) {
    return undefined;
  }
  const paired = row.fim !== undefined && !autocompleteCost(row).fits;
  return makeOption(row, autocomplete, setUp, paired);
}

function remoteLine(name: string): string {
  return `Column 80 is running on the remote host "${name}"; these options are for that machine's hardware, not this one's. Cloud function generation works from either.`;
}

export function recommend(machine: Machine, rows: readonly CatalogueRow[] = CATALOGUE): Recommendation {
  let summary: string;
  try {
    summary = machineSummary(machine);
  } catch {
    summary = "this machine";
  }
  const remote = machine.remoteName ? remoteLine(machine.remoteName) : undefined;
  const result: Recommendation = { summary, options: [], excluded: [], ...(remote ? { remote } : {}) };
  try {
    const key = platformKey(machine);
    const eligible: Array<{ row: CatalogueRow; order: number }> = [];
    rows.forEach((catalogueRow, order) => {
      // This platform's measurements, so labels, the guide and the setup's
      // speed check all see the numbers measured where they will run.
      const row = rowForPlatform(catalogueRow, key);
      if (!row.gates.platforms.includes(key)) {
        return; // another platform's row: silent (A5)
      }
      const reason = firstFailingGate(row, machine);
      if (reason !== undefined) {
        result.excluded.push({ rowId: row.id, reason: `${row.name} ${reason}.` });
      } else {
        eligible.push({ row, order });
      }
    });
    // Runtime trusted, then awaiting a live check (G2); `rank`, the
    // intelligence order, within each (G1); catalogue order breaks a tie.
    // Never by tok/s, never by autocomplete.
    eligible.sort((a, b) => sortGroup(a.row) - sortGroup(b.row) || a.row.rank - b.row.rank || a.order - b.order);

    const managedAuto = MANAGED_AUTOMATION[key] === true && !machine.remoteName;
    eligible.forEach(({ row }, i) => {
      const setUp: Option["setUp"] = row.runtime === "ollama" || managedAuto ? "automatic" : "steps";
      const cost = autocompleteCost(row);
      if (!row.fim) {
        result.options.push(makeOption(row, false, setUp, false));
      } else if (cost.fits) {
        result.options.push(makeOption(row, true, setUp, false));
      } else {
        // The price is real: show both, faster (no autocomplete) first.
        const without = makeOption(row, false, setUp, true);
        const withFim = makeOption(row, true, setUp, true);
        result.options.push(without, withFim);
        if (i === 0) {
          result.j2 = { without, with: withFim };
        }
      }
    });
  } catch {
    // A malformed row must not take the setup surface down: whatever was decided
    // before the fault stands, and nothing unchecked is added.
  }
  return result;
}
