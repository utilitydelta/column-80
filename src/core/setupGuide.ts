// "Show me the steps": a markdown guide for one option on one machine, with
// exact copy-pasteable commands. Generated from the catalogue row's pinned
// artifacts and launch args and this machine's facts; nothing in it is typed by
// hand per model. Pure. Contract: session-v97/m1-surface.md §4, A2, A4, A8.
//
// Two rules the text keeps: every URL it prints is on a host the row lists (or
// loopback, where the reader's own server listens), and every download it prints
// is pinned to the commit or release that was measured.

import * as path from "path";
import { BASALT_PYTHON, FIM_ROW, LLAMA_CPP_RELEASE, artifactsFor, downloadBytesFor, driverFloor, loopbackArgs } from "./catalogue";
import type { Artifact, CatalogueRow } from "./catalogue";
import { FIM_NUM_CTX } from "./budgetProfile";
import { compareVersions, machineSummary, platformKey } from "./machine";
import type { Machine } from "./machine";
import type { Option } from "./recommend";

export interface GuideInput {
  option: Option;
  machine: Machine;
  storeDir: string;
  port: number;
}

type Shell = "bash" | "powershell";

interface Ctx {
  row: CatalogueRow;
  option: Option;
  machine: Machine;
  key: string;
  shell: Shell;
  storeDir: string;
  port: number;
  join: (...parts: string[]) => string;
}

function gbText(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

function fence(shell: Shell, lines: string[]): string {
  return ["```" + shell, ...lines, "```"].join("\n");
}

function q(p: string): string {
  return `"${p}"`;
}

/** Weights and drafts (the platform-free artifacts). */
function modelArtifacts(row: CatalogueRow): Artifact[] {
  return row.artifacts.filter((a) => a.platform === undefined);
}

/** The row's launch args, verbatim (they name model files relative to the
 *  models dir the step `cd`s into), then the loopback binding. */
function launchArgs(args: readonly string[], c: Ctx): string {
  return [...args, ...loopbackArgs(c.port)].map((a) => (/[\s"'$`\\]/.test(a) ? q(a) : a)).join(" ");
}

function hashCheck(c: Ctx, file: string, sha256: string): string {
  if (c.shell === "powershell") {
    return `(Get-FileHash -Algorithm SHA256 ${q(file)}).Hash -eq "${sha256}"   # prints True`;
  }
  return c.machine.platform === "darwin"
    ? `echo "${sha256}  ${file}" | shasum -a 256 -c -`
    : `echo "${sha256}  ${file}" | sha256sum -c -`;
}

function download(c: Ctx, url: string, dest: string): string {
  // -C - resumes an interrupted download; the URLs carry the pinned commit.
  return c.shell === "powershell" ? `curl.exe -L -C - -o ${q(dest)} "${url}"` : `curl -L -C - -o ${q(dest)} "${url}"`;
}

function mkdirs(c: Ctx, dirs: string[]): string {
  return c.shell === "powershell"
    ? `New-Item -ItemType Directory -Force ${dirs.map(q).join(",")} | Out-Null`
    : `mkdir -p ${dirs.map(q).join(" ")}`;
}

function whatYouGet(c: Ctx): string[] {
  const { row, option } = c;
  const speed =
    option.tokS !== undefined
      ? `${option.tokS} tok/s measured on an RTX 5080${row.measuredOn?.[c.key] !== undefined && c.shell === "powershell" ? " under Windows" : ""}; Column 80 measures your card when it sets up`
      : "estimate: not measured yet";
  const lines = [
    "## What you get",
    "",
    `- **Function generation:** ${row.name}, ${speed}.`,
    `- **Context window:** ${option.ctx.toLocaleString("en-US")} tokens.`,
    `- **Autocomplete:** ${option.autocomplete ? "on" : "off"}.`,
    row.runtime === "ollama"
      ? `- **Download:** up to ${gbText(downloadBytesFor(row, c.key))}; Ollama skips any layers it already has, so a sibling tag of a model you have costs less.`
      : `- **Download:** about ${gbText(downloadBytesFor(row, c.key))}.`,
    `- **Why this one:** ${row.why}.`,
  ];
  if (row.awaitingLiveCheck) {
    const measured = option.tokS !== undefined ? "the speed was measured, but " : "";
    lines.push(`- **Not yet verified on this machine type:** ${measured}a from-nothing setup on this kind of machine has not been run yet.`);
  }
  return lines;
}

function beforeYouStart(c: Ctx): string[] {
  const { row, machine } = c;
  const items: string[] = [];
  if (row.runtime === "ollama") {
    if (row.ollamaMinVersion) {
      items.push(`- Ollama ${row.ollamaMinVersion} or newer; check with \`ollama --version\`. Older versions cannot run this tag.`);
    }
  } else {
    const floor = driverFloor(row, c.key);
    if (floor) {
      const have = machine.gpu ? `this machine has ${machine.gpu.driverVersion}` : "no NVIDIA driver was found on this machine";
      items.push(`- NVIDIA driver ${floor} or newer; ${have}.`);
    }
    // A driver past the floor can still sit in a blocked range; the floor line
    // alone would tell that user they are fine.
    const gpu = machine.gpu;
    for (const b of gpu ? (row.gates.blockedDrivers ?? []) : []) {
      if (b.platforms && !b.platforms.includes(c.key)) {
        continue;
      }
      if (gpu && compareVersions(gpu.driverVersion, b.from) >= 0 && compareVersions(gpu.driverVersion, b.below) < 0) {
        items.push(
          `- This driver (${gpu.driverVersion}) is in a blocked range, ${b.from} builds before ${b.below}: ${b.why}. Update to ${b.below} or newer.`,
        );
      }
    }
    if (row.gates.minGlibc && machine.platform === "linux") {
      items.push(
        `- glibc ${row.gates.minGlibc} or newer (Ubuntu 24.04 or later); this machine has ${machine.glibc ?? "an unknown version"}.`,
      );
    }
  }
  const minOllama = c.option.autocomplete ? row.fim?.minOllama : undefined;
  if (minOllama) {
    items.push(
      `- Autocomplete with this model needs Ollama ${shortVersion(minOllama)} or newer; check with \`ollama --version\`. If yours is older, pick the no-autocomplete option or upgrade Ollama: beside this model, Ollama 0.30 was measured to slow generation about 25 times.`,
    );
  }
  if (row.runtime === "ollama") {
    items.push(`- About ${row.gates.minDiskGB} GB of free disk where Ollama keeps its models.`);
  } else {
    const free = machine.freeDiskMB !== undefined ? `; ${Math.round(machine.freeDiskMB / 1024)} GB is free there now` : "";
    items.push(`- About ${row.gates.minDiskGB} GB of free disk under \`${c.storeDir}\`${free}.`);
  }
  return ["## Before you start", "", ...items];
}

/** NVIDIA's Windows driver quietly moves GPU memory to system RAM when a model
 *  does not fit, and no launch flag turns that off (goal, scout finding 7). */
function sysmemStep(exe: string): string {
  return [
    `Turn off the CUDA memory fallback for \`${exe}\`: NVIDIA Control Panel → Manage 3D settings → Program settings → add \`${exe}\` → CUDA – Sysmem Fallback Policy → **Prefer No Sysmem Fallback**.`,
    "Without it Windows silently spills the model into system RAM when it does not fit, and generation crawls instead of failing.",
  ].join(" ");
}

function modelSteps(c: Ctx): string[] {
  const models = modelArtifacts(c.row);
  const dls = models.map((a) => download(c, a.url, c.join(c.storeDir, "models", a.file)));
  const checks = models.map((a) => hashCheck(c, c.join(c.storeDir, "models", a.file), a.sha256));
  return [
    `Download the model files, pinned to ${c.row.measured ? "the exact commit that was measured" : "an exact commit"}:\n\n${fence(c.shell, dls)}`,
    `Check each file against its expected sha256. Delete any file that fails and download it again:\n\n${fence(c.shell, checks)}`,
  ];
}

function autocompleteStep(c: Ctx): string[] {
  if (!c.option.autocomplete) {
    return [];
  }
  return [
    `Autocomplete runs on Ollama's \`${FIM_ROW.ollamaTag}\` beside this server. If you do not have it yet:\n\n${fence(c.shell, [`ollama pull ${FIM_ROW.ollamaTag}`])}\n\nOllama keeps its weights as the blob \`sha256-${FIM_ROW.sha256}\` (${FIM_ROW.sizeBytes.toLocaleString("en-US")} bytes), the file every autocomplete number here was measured with.`,
  ];
}

/** This option leaves autocomplete off, and its launch takes the GPU memory the
 *  autocomplete model would need: Column 80's autocomplete must be off, and
 *  Ollama must not be holding the model, before the server starts. */
function autocompleteOffStep(c: Ctx): string[] {
  if (c.option.autocomplete) {
    return [];
  }
  return [
    `This setup has no room for autocomplete beside the model. Turn it off first: run **Column 80: Set Up Models → Turn autocomplete off** from the command palette, then unload the autocomplete model if Ollama has it loaded:\n\n${fence(c.shell, [`ollama stop ${FIM_ROW.ollamaTag}`])}`,
  ];
}

/** The keep_alive every product FIM request sends (src/core/ollama.ts
 *  KEEP_ALIVE_S, which is not exported; a test holds the two equal). */
export const FIM_KEEP_ALIVE_S = 1800;

/** The generator sizes itself to the VRAM free when it starts (Basalt its expert
 *  cache, llama-server its offload), so the autocomplete model must already be
 *  in GPU memory or it will not fit later. An empty prompt makes Ollama load
 *  the model without generating; the request has the product's own shape, so
 *  the first real FIM request does not reload it at another window size. */
function preloadFimStep(c: Ctx): string[] {
  if (!c.option.autocomplete || c.row.runtime === "ollama") {
    return [];
  }
  const url = "127.0.0.1:11434/api/generate";
  const body = JSON.stringify({ model: FIM_ROW.ollamaTag, prompt: "", keep_alive: FIM_KEEP_ALIVE_S, options: { num_ctx: FIM_NUM_CTX } });
  const cmd = c.shell === "powershell" ? `'${body}' | curl.exe -s ${url} -d '@-'` : `curl -s ${url} -d '${body}'`;
  const who = c.row.runtime === "basalt" ? "Basalt" : "the server";
  return [
    `Load the autocomplete model into GPU memory before ${who} starts. The order matters: ${who} sizes itself to the GPU memory that is free when it starts, so autocomplete loaded afterwards would not fit:\n\n${fence(c.shell, [cmd])}`,
  ];
}

/** "0.40.0" reads as "0.40". */
function shortVersion(v: string): string {
  return v.replace(/(\.\d+)\.0$/, "$1");
}

/** The Linux server archive unpacks to `llama-<tag>/`. */
function linuxBinDir(c: Ctx, dir: string): string {
  return c.join(dir, `llama-${LLAMA_CPP_RELEASE.tag}`);
}

/** The CUDA runtime archive unpacks to a folder named after itself, so the
 *  loader needs both folders (spikes/bin/env.sh); without the runtime, the CUDA
 *  backend fails to load silently and the server runs on the CPU. */
function linuxLibPath(c: Ctx, dir: string, cudart: Artifact): string {
  const cudartDir = c.join(dir, cudart.file.replace(/\.tar\.gz$/, ""));
  return `LD_LIBRARY_PATH=${q(`${linuxBinDir(c, dir)}:${cudartDir}`)}`;
}

function llamaSteps(c: Ctx): string[] {
  const build = LLAMA_CPP_RELEASE.builds[c.key];
  const runtime = artifactsFor(c.row, c.key).filter((a) => a.platform !== undefined);
  const archive = runtime.find((a) => a.file.startsWith("llama-"));
  const cudart = runtime.find((a) => a.file.startsWith("cudart-"));
  const launch = c.option.autocomplete && c.row.fim ? c.row.fim.launch : c.row.launch;
  const dir = c.join(c.storeDir, "llama.cpp");
  const out: string[] = [`Make the folders:\n\n${fence(c.shell, [mkdirs(c, [dir, c.join(c.storeDir, "models")])])}`];
  if (!build || !archive || !cudart) {
    out.push("llama.cpp publishes no pinned CUDA build for this platform.");
    return out;
  }
  const fetchAndCheck = [download(c, archive.url, c.join(dir, archive.file)), download(c, cudart.url, c.join(dir, cudart.file))];
  const checks = [hashCheck(c, c.join(dir, archive.file), archive.sha256), hashCheck(c, c.join(dir, cudart.file), cudart.sha256)];
  if (c.shell === "powershell") {
    out.push(
      [
        `Download llama.cpp ${LLAMA_CPP_RELEASE.tag}, the build the speeds were measured on, and its CUDA runtime; check both, then unpack them into one folder:`,
        "",
        fence(c.shell, [
          `cd ${q(dir)}`,
          ...fetchAndCheck,
          ...checks,
          `Expand-Archive ${q(archive.file)} -DestinationPath . -Force`,
          `Expand-Archive ${q(cudart.file)} -DestinationPath . -Force`,
        ]),
        "",
        `Windows Defender has flagged official llama.cpp CUDA archives before; if \`${build.exe}\` is missing after extracting, that is why.`,
      ].join("\n"),
    );
    out.push(sysmemStep(build.exe));
  } else {
    out.push(
      [
        `Download llama.cpp ${LLAMA_CPP_RELEASE.tag}, the build the speeds were measured on, and its CUDA runtime; check both, then unpack them. Each unpacks into its own folder:`,
        "",
        fence(c.shell, [
          `cd ${q(dir)}`,
          ...fetchAndCheck,
          ...checks,
          `tar -xzf ${q(archive.file)}`,
          `tar -xzf ${q(cudart.file)}`,
        ]),
      ].join("\n"),
    );
    out.push(
      `Check llama.cpp can use the GPU. It must list your card as a CUDA device; if it prints \`(none)\`, stop here, because the server would run on the CPU:\n\n${fence(c.shell, [`${linuxLibPath(c, dir, cudart)} ${q(c.join(linuxBinDir(c, dir), build.exe))} --list-devices`])}`,
    );
  }
  out.push(...modelSteps(c));
  out.push(...autocompleteStep(c));
  out.push(...autocompleteOffStep(c));
  out.push(...preloadFimStep(c));
  const args = launchArgs(launch, c);
  const models = c.join(c.storeDir, "models");
  if (c.shell === "powershell") {
    out.push(
      `Start the server from the models folder. It listens on this machine only (127.0.0.1):\n\n${fence(c.shell, [`cd ${q(models)}`, `& ${q(c.join(dir, build.exe))} ${args}`])}`,
    );
    out.push(`Check it is up; it answers \`{"status":"ok"}\` once loaded (a few seconds):\n\n${fence(c.shell, [`curl.exe -s 127.0.0.1:${c.port}/health`])}`);
  } else {
    out.push(
      `Start the server from the models folder. It listens on this machine only (127.0.0.1):\n\n${fence(c.shell, [`cd ${q(models)}`, `${linuxLibPath(c, dir, cudart)} ${q(c.join(linuxBinDir(c, dir), build.exe))} ${args}`])}`,
    );
    out.push(`Check it is up; it answers \`{"status":"ok"}\` once loaded (a few seconds):\n\n${fence(c.shell, [`curl -s 127.0.0.1:${c.port}/health`])}`);
  }
  return out;
}

function basaltSteps(c: Ctx): string[] {
  const archive = artifactsFor(c.row, c.key).find((a) => a.platform !== undefined);
  const dir = c.join(c.storeDir, "basalt");
  const out: string[] = [`Make the folders:\n\n${fence(c.shell, [mkdirs(c, [dir, c.join(c.storeDir, "models")])])}`];
  if (!archive) {
    out.push("Basalt publishes no build for this platform.");
    return out;
  }
  const uvBase = `https://github.com/astral-sh/uv/releases/download/${BASALT_PYTHON.uvVersion}`;
  const engineDir = archive.file.replace(/\.(tar\.gz|zip)$/, "");
  const launch = launchArgs(c.row.launch, c);
  const engine = c.join(dir, engineDir);
  // uv's cache stays inside the Basalt folder, so cleaning it touches nothing
  // else on the machine.
  const uvCache = c.join(dir, "uv-cache");
  const models = c.join(c.storeDir, "models");
  if (c.shell === "powershell") {
    const uvZip = "uv-x86_64-pc-windows-msvc.zip";
    out.push(
      "Column 80 cannot set Basalt up for you yet, and Basalt says its quality is not measured on Windows; tried by hand on an RTX 5080 it ran at about 330 tok/s (542 on Linux). For a little more speed, grant your account \"Lock pages in memory\" (secpol.msc → Local Policies → User Rights Assignment, then sign out and back in): without it Basalt uses 4 KB pages and says so in its log. If this GPU drives your display, a long request can hit the driver timeout (TDR): raising `TdrDelay` under `HKLM\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers` needs an administrator and a reboot. A load that fails on memory usually means the page file is too small.",
    );
    out.push(
      `Download Basalt ${archive.commit ?? ""}, check it, and unpack it:\n\n${fence(c.shell, [
        `cd ${q(dir)}`,
        download(c, archive.url, c.join(dir, archive.file)),
        hashCheck(c, c.join(dir, archive.file), archive.sha256),
        `Expand-Archive ${q(archive.file)} -DestinationPath . -Force`,
      ])}`,
    );
    out.push(sysmemStep("basalt.exe"));
    out.push(
      `Install Basalt's Python side with a private copy of uv (nothing system-wide):\n\n${fence(c.shell, [
        download(c, `${uvBase}/${uvZip}`, c.join(dir, uvZip)),
        download(c, `${uvBase}/${uvZip}.sha256`, c.join(dir, `${uvZip}.sha256`)),
        `(Get-FileHash -Algorithm SHA256 ${q(uvZip)}).Hash -eq ((Get-Content ${q(`${uvZip}.sha256`)}) -split ' ')[0]   # prints True`,
        `Expand-Archive ${q(uvZip)} -DestinationPath uv -Force`,
        `cd ${q(engineDir)}`,
        `$env:UV_PYTHON_PREFERENCE = "only-managed"`,
        `$env:UV_CACHE_DIR = ${q(uvCache)}`,
        `..\\uv\\uv.exe sync --locked --python ${BASALT_PYTHON.python}`,
        `..\\uv\\uv.exe pip install --python .venv\\Scripts\\python.exe ${BASALT_PYTHON.cublasWheel}`,
        "..\\uv\\uv.exe cache clean",
      ])}`,
    );
    out.push(...modelSteps(c));
    out.push(...autocompleteStep(c));
    out.push(...autocompleteOffStep(c));
    out.push(...preloadFimStep(c));
    out.push(
      `Start Basalt with the cuBLAS libraries on PATH. It listens on this machine only (127.0.0.1):\n\n${fence(c.shell, [
        `$cublas = (Get-ChildItem -Recurse ${q(c.join(engine, ".venv"))} -Filter cublas64_13.dll | Select-Object -First 1).DirectoryName`,
        `$env:PATH = "$cublas;$env:PATH"`,
        `cd ${q(models)}`,
        `& ${q(c.join(engine, "bin", "basalt.exe"))} ${launch}`,
      ])}`,
    );
    out.push(
      `It is ready when \`/health\` reports \`"loaded":true\` (about 15 seconds; an early 200 with \`"status":"starting"\` is not ready):\n\n${fence(c.shell, [`curl.exe -s 127.0.0.1:${c.port}/health`])}`,
    );
    return out;
  }
  const uvTar = "uv-x86_64-unknown-linux-gnu.tar.gz";
  out.push(
    `Download Basalt ${archive.commit ?? ""}, check it, and unpack it:\n\n${fence(c.shell, [
      `cd ${q(dir)}`,
      download(c, archive.url, c.join(dir, archive.file)),
      hashCheck(c, c.join(dir, archive.file), archive.sha256),
      `tar -xzf ${q(archive.file)}`,
    ])}`,
  );
  out.push(
    `Install Basalt's Python side with a private copy of uv (no root, nothing system-wide; about 600 MB):\n\n${fence(c.shell, [
      download(c, `${uvBase}/${uvTar}`, c.join(dir, uvTar)),
      download(c, `${uvBase}/${uvTar}.sha256`, c.join(dir, `${uvTar}.sha256`)),
      `sha256sum -c ${q(`${uvTar}.sha256`)}`,
      `tar -xzf ${q(uvTar)}`,
      `cd ${q(engineDir)}`,
      `UV_CACHE_DIR=${q(uvCache)} UV_PYTHON_PREFERENCE=only-managed ../uv-x86_64-unknown-linux-gnu/uv sync --locked --python ${BASALT_PYTHON.python}`,
      `UV_CACHE_DIR=${q(uvCache)} ../uv-x86_64-unknown-linux-gnu/uv pip install --python .venv/bin/python ${BASALT_PYTHON.cublasWheel}`,
      `UV_CACHE_DIR=${q(uvCache)} ../uv-x86_64-unknown-linux-gnu/uv cache clean`,
    ])}`,
  );
  out.push(...modelSteps(c));
  out.push(...autocompleteStep(c));
  out.push(...autocompleteOffStep(c));
  out.push(...preloadFimStep(c));
  out.push(
    `Start Basalt with its cuBLAS on the loader path. It listens on this machine only (127.0.0.1):\n\n${fence(c.shell, [
      `cd ${q(models)}`,
      `LD_LIBRARY_PATH=${q(c.join(engine, ".venv", "lib", `python${BASALT_PYTHON.python}`, "site-packages", "nvidia", "cu13", "lib"))} ${q(c.join(engine, "bin", "basalt"))} ${launch}`,
    ])}`,
  );
  out.push(
    `It is ready when \`/health\` reports \`"loaded":true\` (about 15 seconds; an early 200 with \`"status":"starting"\` is not ready):\n\n${fence(c.shell, [`curl -s 127.0.0.1:${c.port}/health`])}`,
  );
  return out;
}

function ollamaSteps(c: Ctx): string[] {
  const pulls = [`ollama pull ${c.row.ollamaTag ?? ""}`];
  if (c.option.autocomplete) {
    pulls.push(`ollama pull ${FIM_ROW.ollamaTag}`);
  }
  const fimNote = c.option.autocomplete
    ? `\n\nThe autocomplete model's weights are the blob \`sha256-${FIM_ROW.sha256}\` (${FIM_ROW.sizeBytes.toLocaleString("en-US")} bytes).`
    : "";
  return [`Pull the model${pulls.length > 1 ? "s" : ""}:\n\n${fence(c.shell, pulls)}${fimNote}`, ...autocompleteOffStep(c)];
}

function connect(c: Ctx): string[] {
  if (c.row.runtime === "ollama") {
    return [
      "## Connect Column 80",
      "",
      `Run **Column 80: Set Up Models** from the command palette, pick **${c.option.label}** and choose **Set it up for me**. With the model already pulled nothing downloads again; Column 80 switches function generation to \`${c.row.ollamaTag ?? ""}\` on Ollama.`,
    ];
  }
  return [
    "## Connect Column 80",
    "",
    `Run **Column 80: Set Up Models → Connect to a server I started** from the command palette. The server is on this machine (\`127.0.0.1\`), port \`${c.port}\`, path \`/v1\`; the box suggests that address with port 8080, so change the port if yours differs. No settings file to edit.`,
  ];
}

export function renderGuide(input: GuideInput): string {
  const { option, machine, storeDir, port } = input;
  const row = option.row;
  const key = platformKey(machine);
  const windows = machine.platform === "win32";
  const c: Ctx = {
    row,
    option,
    machine,
    key,
    shell: windows ? "powershell" : "bash",
    storeDir,
    port,
    join: windows ? path.win32.join : path.posix.join,
  };

  const lines: string[] = [`# Set up ${option.label} on ${machineSummary(machine)}`];
  if (machine.remoteName) {
    lines.push(
      "",
      `Column 80 is running on the remote host "${machine.remoteName}". Run these steps on that machine, not on this one.`,
    );
  }
  lines.push("", ...whatYouGet(c), "", ...beforeYouStart(c), "", "## Steps", "");

  const steps = row.runtime === "basalt" ? basaltSteps(c) : row.runtime === "llama-server" ? llamaSteps(c) : ollamaSteps(c);
  steps.forEach((s, i) => {
    const [first, ...rest] = s.split("\n");
    lines.push(`${i + 1}. ${first}`);
    for (const r of rest) {
      lines.push(r === "" ? "" : `   ${r}`);
    }
    lines.push("");
  });
  lines.push(...connect(c), "");
  return lines.join("\n");
}
