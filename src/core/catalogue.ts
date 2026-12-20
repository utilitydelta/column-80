// The model catalogue: data, not code. Each row is one way to run function
// generation on one class of machine, with the gates a machine must pass, the
// pinned bytes it needs, the exact launch, and what it was measured to do. The
// recommender (recommend.ts) only filters by gates and sorts; every judgement
// lives here, where a reviewer can check it against its source.
//
// Rules this file keeps (session-v97/goal.md, Invariants 3-5; m1-surface.md §2
// and amendments A1-A8):
// - Every artifact is pinned: URL at a commit, size, full sha256. Never a
//   "latest" URL: the measured Basalt pack was replaced on HF `main` on
//   2026-12-18 and a pinned commit still serves the measured bytes
//   (research/model-catalogue.md §3.3).
// - A MEASURED row names its evidence file. A row without `measured` is
//   UNMEASURED and its `why` says why it is offered anyway.
// - Every managed launch passes -ngl, -c and -np explicitly (spikes/README.md S4:
//   an unset arg can be silently shrunk by `--fit`). Launch args never carry
//   --host or --port: whoever starts the server appends
//   `--host 127.0.0.1 --port <port>` (goal Invariant 4).
// - VRAM bounds are MiB as nvidia-smi reports them, written against real cards
//   (A7): the 16 GB band starts at 15000, the 24 GB band at 22000.
//
// Launch args name model files by their artifact `file`, resolved against the
// directory the weights live in (a guide `cd`s there first; the M2 launcher maps
// each name to its store object). The args are therefore printable verbatim.

export type Runtime = "llama-server" | "basalt" | "ollama";

export interface Artifact {
  url: string;
  /** The repository commit or release tag the URL resolves at. */
  commit?: string;
  sizeBytes: number;
  sha256: string;
  /** File name on disk. */
  file: string;
  /** Platform key this artifact is for (a runtime binary). Absent = every platform. */
  platform?: string;
}

/** Generation tok/s on the reference box. `source` names the evidence file. */
export interface Measured {
  tokS: number;
  source: string;
  date: string;
}

export interface FimVariant {
  /** Gen tok/s with FIM co-resident. Undefined = unmeasured. */
  tokS: number | undefined;
  /** Gen context with FIM co-resident. */
  ctx: number;
  /** Gen launch args with FIM. Empty for ollama rows (Ollama owns placement). */
  launch: string[];
  /** The oldest Ollama (the autocomplete server) this variant works beside, when
   *  an older one was measured to break it. Not probed in M1: the guide says it. */
  minOllama?: string;
}

export interface BlockedDriverRange {
  /** Inclusive. */
  from: string;
  /** Exclusive. */
  below: string;
  /** Platform keys this range applies on. Absent = every platform. */
  platforms?: string[];
  /** One plain clause: what goes wrong on these drivers. */
  why: string;
}

export interface CatalogueRow {
  /** Stable, kebab. */
  id: string;
  name: string;
  /** One line, developer terms. */
  what: string;
  runtime: Runtime;
  gates: {
    /** Platform keys, `${platform}-${arch}` (see machine.ts platformKey). */
    platforms: string[];
    /** MiB as nvidia-smi reports it. */
    minVramMB?: number;
    /** A band's upper edge (the next band's min - 1), so a bigger card is not
     *  offered a pack sized for a smaller one. */
    maxVramMB?: number;
    computeCap?: { min: string; max?: string };
    minDriver?: string;
    blockedDrivers?: BlockedDriverRange[];
    /** Linux only. */
    minGlibc?: string;
    /** System RAM, or unified memory on a Mac. */
    minRamGB?: number;
    minDiskGB: number;
  };
  /** Empty for ollama rows. */
  artifacts: Artifact[];
  ollamaTag?: string;
  /** Ollama rows: the `think` value fn-gen sends for `ollamaTag`. These models
   *  reason by default on Ollama, and reasoning is billed to maxTokens, so the
   *  rows set false the way the tier table does for qwen3.8. */
  think?: boolean;
  /** Oldest Ollama that runs `ollamaTag`. */
  ollamaMinVersion?: string;
  /** Gen launch args without FIM (managed rows). */
  launch: string[];
  /** Gen context without FIM. */
  ctx: number;
  /** Gen tok/s without FIM. Absent = UNMEASURED. */
  measured?: Measured;
  /** Gen tok/s on the reference card under one platform key, where it differs
   *  from `measured` (Linux). `rowForPlatform` puts it in place of `measured`.
   *  Without `fimTokS` autocomplete beside it is unmeasured there, so that
   *  platform's row offers no autocomplete. */
  measuredOn?: Readonly<Record<string, Measured & { fimTokS?: number }>>;
  /** Measured on the reference box, but its runtime has not passed a live
   *  from-nothing setup (goal M3). Sorts after every other measured row (A1). */
  awaitingLiveCheck?: boolean;
  /** Absent = FIM cannot run beside it. */
  fim?: FimVariant;
  /** Peak total VRAM of the no-FIM launch, desktop running, MiB. */
  peakMiB?: number;
  /** M2 measurement (`-ngl 0`); absent until then. Twice it is the floor a live
   *  setup must clear (goal Invariant 5c, `verify.ts` `tokSFloor`). */
  cpuOnlyTokS?: number;
  /** The residency floor (goal Invariant 5b): the MiB the gen server's pid must hold
   *  in `nvidia-smi --query-compute-apps`, = the gen model plus draft artifact sizes
   *  x 0.9. llama-server rows only: Basalt keeps experts in RAM, so its weights
   *  overstate what it holds on the GPU; M3 sets its floor from its live J1. */
  weightMiB?: number;
  /** Sum of every artifact, or the ollama tag's size. `downloadBytesFor` gives
   *  one platform's figure. */
  downloadBytes: number;
  hosts: string[];
  /** Intelligence order (G1), lower = smarter: published coding benchmarks
   *  first, more bits first for one model, speed only to break a tie. Authored;
   *  the evidence is in `why`. `recommend` sorts on it within a trust group. */
  rank: number;
  /** One line, authored from evidence. */
  why: string;
  licence: string;
}

/** `row` as this platform sees it: `measuredOn[key]` in place of `measured`,
 *  and with no FIM variant when autocomplete was not measured there. */
export function rowForPlatform(row: CatalogueRow, key: string): CatalogueRow {
  const m = row.measuredOn?.[key];
  if (m === undefined) {
    return row;
  }
  const { fimTokS, ...measured } = m;
  const { fim, ...rest } = row;
  return {
    ...rest,
    measured,
    ...(fim !== undefined && fimTokS !== undefined ? { fim: { ...fim, tokS: fimTokS } } : {}),
  };
}

/** Appended to every managed launch by whoever starts it. */
export function loopbackArgs(port: number): string[] {
  return ["--host", "127.0.0.1", "--port", String(port)];
}

// The common llama-server flags of every gen launch measured in spikes/README.md
// S2 (spikes/bin/try.sh), minus `--alias`, which is per row.
const LLAMA_GEN_COMMON = ["-np", "1", "-ngl", "999", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0", "--reasoning", "off", "--jinja"];

function llamaGen(alias: string, model: Artifact, draft: Artifact, ctx: number, extra: string[]): string[] {
  return ["-m", model.file, "--spec-draft-model", draft.file, ...extra, "-c", String(ctx), ...LLAMA_GEN_COMMON, "--alias", alias];
}

const HF_HOSTS = ["huggingface.co", "us.aws.cdn.hf.co"];
// github.com redirects release downloads to this host.
const GITHUB_HOSTS = ["github.com", "release-assets.githubusercontent.com"];
const PYPI_HOSTS = ["pypi.org", "files.pythonhosted.org"];
// Where the FIM model comes from when it is not already in a local Ollama (A3).
const OLLAMA_REGISTRY = "registry.ollama.ai";

function hf(repo: string, commit: string, repoPath: string, sizeBytes: number, sha256: string): Artifact {
  const file = repoPath.split("/").pop() ?? repoPath;
  return { url: `https://huggingface.co/${repo}/resolve/${commit}/${repoPath}`, commit, sizeBytes, sha256, file };
}

// Commits and sha256 below are the huggingface_hub download records of the very
// files session-v95 measured (session-v95-fast-local-models/models/*/.cache/
// huggingface/download/*.metadata: commit, then sha256). The Basalt pack's pair
// is also in spikes/basalt-install/results.jsonl (`x-repo-commit`,
// `x-linked-etag`); the four GGUF hashes reappear as the blob digests Ollama
// computed in spikes/ollama040/logs/create-{q38,g4}.log.
const BASALT_PACK_16GB = hf(
  "florian862-art/Qwen4-35B-A3B-STQ-Basalt",
  "d9628b8f6263f62adac41828e546b32541b98054",
  "Qwen4-35B-A3B-STQ-3.000bpw-16GB.basalt",
  28_514_016_766,
  "68764eee99973f03d2e5a1a52f89d29207b8abf6f7c2b84c7f9f8319d48b8703",
);
const GEMMA4_26B_IQ4XS = hf(
  "unsloth/gemma-4-26B-A4B-it-GGUF",
  "c099eb48e663fd284577b04978a94ffccb261841",
  "gemma-4-26B-A4B-it-UD-IQ4_XS.gguf",
  13_597_177_568,
  "babd1e389d386352f71600765d37390f7dc993fbfad6725caccf996ffe34aecf",
);
const GEMMA4_26B_MTP = hf(
  "unsloth/gemma-4-26B-A4B-it-GGUF",
  "c099eb48e663fd284577b04978a94ffccb261841",
  "MTP/mtp-gemma-4-26B-A4B-it-Q8_0.gguf",
  461_766_816,
  "6326fb9f5e487aa8dcdd313a091e3c67724cb2a666ec3b7d2895b5b26d93ed1b",
);
const QWEN38_27B_Q3KXL = hf(
  "unsloth/Qwen3.8-27B-GGUF",
  "4af51b3542f775b0a8e4b310bfb3f17e01c306c9",
  "Qwen3.8-27B-UD-Q3_K_XL.gguf",
  13_146_393_504,
  "7b20f0679da6f5c6ec7971e241630f44fe1e123e5c99bfea90c433268b355723",
);
const QWEN38_27B_DFLASH2 = hf(
  "z-lab/Qwen3.8-27B-DFlash2-GGUF",
  "2d9571f8ce46e151f61c6499c99dee6079e1d610",
  "Qwen3.8-27B-DFlash2-Q4_K_M.gguf",
  1_143_006_816,
  "1a25c56858e1ebe93f2718ac1d49d1151f9323325c1bbfd6209370f4db131ebd",
);

// Basalt v0.8.0 archives: size and sha256 from the minisign-verified release.json
// (spikes/basalt-install/release-v0.8.0.json).
function basaltArchive(platform: string, file: string, sizeBytes: number, sha256: string): Artifact {
  return {
    url: `https://github.com/jesdga95/basalt/releases/download/v0.8.0/${file}`,
    commit: "v0.8.0",
    sizeBytes,
    sha256,
    file,
    platform,
  };
}
const BASALT_LINUX = basaltArchive(
  "linux-x64",
  "basalt-v0.8.0-linux-x64.tar.gz",
  95_759_592,
  "f398fc998b1d54136c400684607c6e0ee2bb2c4169f179c700976c7da0da85bd",
);
const BASALT_WINDOWS = basaltArchive(
  "win32-x64",
  "basalt-v0.8.0-windows-x64.zip",
  91_517_185,
  "2fdcc6b2a0644152b075539fbabb11671398afb20a45163283024eed8b5a26bd",
);

// llama.cpp b13435 runtime archives: size and sha256 are the GitHub release API
// digests (session-v97/research/pins/llama-cpp-b13435.json).
const LLAMA_TAG = "b13435";
const LLAMA_PINS = "session-v97/research/pins/llama-cpp-b13435.json";
function llamaArchive(platform: string, file: string, sizeBytes: number, sha256: string): Artifact {
  return {
    url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}/${file}`,
    commit: LLAMA_TAG,
    sizeBytes,
    sha256,
    file,
    platform,
  };
}
const LLAMA_RUNTIME = [
  llamaArchive("linux-x64", "llama-b13435-bin-ubuntu-cuda-12.8-x64.tar.gz", 243_208_307, "1d675766960981da835b23a5ef0031a2d86992b3782572a0123f34157f18ac52"),
  llamaArchive("linux-x64", "cudart-llama-b13435-bin-ubuntu-cuda-12.8-x64.tar.gz", 594_379_621, "9c1068ed3402dffdea1e91656ca65b4f4d7be9360702275b5cba1a6337479eea"),
  llamaArchive("win32-x64", "llama-b13435-bin-win-cuda-13.5-x64.zip", 230_106_910, "87fbc108d57e6aad439463efa6d1753702eae45fecbca133616247e5b6737dde"),
  llamaArchive("win32-x64", "cudart-llama-bin-win-cuda-13.5-x64.zip", 426_314_199, "c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba"),
];

// Band-row weights: HF commit, lfs sha256 and size from
// session-v97/research/pins/hf-band-rows.json; the files are the picks of
// research/model-catalogue.md §1, none of them run here.
const QWEN38_27B_Q4KXL = hf(
  "unsloth/Qwen3.8-27B-GGUF",
  "4af51b3542f775b0a8e4b310bfb3f17e01c306c9",
  "Qwen3.8-27B-UD-Q4_K_XL.gguf",
  17_659_407_264,
  "2a5f3565f39cf885103da591182c1266da64745737b42b452fd3e675369f1211",
);
const QWEN38_27B_Q6K = hf(
  "unsloth/Qwen3.8-27B-GGUF",
  "4af51b3542f775b0a8e4b310bfb3f17e01c306c9",
  "Qwen3.8-27B-UD-Q6_K.gguf",
  21_980_441_504,
  "6cac55f876015d6d4b94b1656d23f79f424ac9b583652aedf0633dba116576a8",
);
const QWEN38_27B_DFLASH2_Q8 = hf(
  "z-lab/Qwen3.8-27B-DFlash2-GGUF",
  "2d9571f8ce46e151f61c6499c99dee6079e1d610",
  "Qwen3.8-27B-DFlash2-Q8_0.gguf",
  2_056_414_816,
  "c18e800daedc59ca68fd13b6a856d795746af6d399a9279ac6a277d1d422f87e",
);
const GEMMA4_12B_Q4KXL = hf(
  "unsloth/gemma-4-12b-it-GGUF",
  "fc034cfff751157913579611efad8462ac1be606",
  "gemma-4-12b-it-UD-Q4_K_XL.gguf",
  7_366_423_360,
  "90fd944d227e9d9b68e7e2c7d5b57b79d4c66ed521b0919fbbd932cf834f6f8e",
);
const GEMMA4_12B_Q3KXL = hf(
  "unsloth/gemma-4-12b-it-GGUF",
  "fc034cfff751157913579611efad8462ac1be606",
  "gemma-4-12b-it-UD-Q3_K_XL.gguf",
  6_022_684_480,
  "30adc491834f9e57625331b5ae2a51d59a817458d6d9406eca4fd71ff88b9295",
);
const GEMMA4_12B_MTP = hf(
  "unsloth/gemma-4-12b-it-GGUF",
  "fc034cfff751157913579611efad8462ac1be606",
  "MTP/mtp-gemma-4-12b-it-Q8_0.gguf",
  465_109_248,
  "145db9094bc0f85f1701e255a2ed216dcc9800fc8bc8631ad00905b456bd451b",
);
const BASALT_PACK_NVFP4 = hf(
  "jesdga/Qwen4-35B-A3B-Basalt",
  "e986e975935d96b01f491dd9f9bf4ca9dce112d5",
  "Qwen4-35B-A3B-NVFP4.basalt",
  34_384_266_513,
  "09bc931b1a7b8e2544fcc2b9d8c567f72e778fd4b4cbad0d7c21f7a74e3d07c0",
);

const SPIKES = "session-v97/spikes/README.md";
const BASALT_WINDOWS_SPIKE = "docs/roadmap.md item 92 (Basalt on Windows, 2026-12-19)";
const DATE = "2026-12-19";

// The Basalt launch measured in S2 (spikes/bin/basalt.sh, the "v95 flags").
// Basalt sizes its expert cache to the free VRAM, so the same launch serves the
// FIM-on and FIM-off cases.
function basaltLaunch(pack: Artifact): string[] {
  return [
    "serve", "--model", pack.file, "--alias", "qwen4", "--max-running", "4",
    "--kv", "nvfp4", "--max-context", "16384", "--ple-io", "ram", "--reasoning-effort", "none",
  ];
}
const BASALT_LAUNCH = basaltLaunch(BASALT_PACK_16GB);

const NVIDIA_PLATFORMS = ["linux-x64", "win32-x64"];

// VRAM bands (A7): real cards' reported MiB; a band's max is the next band's min - 1.
const BAND_8GB_MIN = 7500;
const BAND_12GB_MIN = 11000;
const BAND_16GB_MIN = 15000;
const BAND_24GB_MIN = 22000;
const BAND_32GB_MIN = 30000;

// The residency floor of a managed row: its weights' MiB x 0.9 (m2-surface.md, verify).
// 0.9 leaves room for a launch that keeps a few experts on the CPU (`-ncmoe 2`).
function weightMiB(...weights: Artifact[]): number {
  return Math.floor((sum(weights) / 1_048_576) * 0.9);
}

function sum(artifacts: readonly Artifact[]): number {
  return artifacts.reduce((s, a) => s + a.sizeBytes, 0);
}

const BASALT_ARTIFACTS = [BASALT_PACK_16GB, BASALT_LINUX, BASALT_WINDOWS];
const GEMMA_ARTIFACTS = [GEMMA4_26B_IQ4XS, GEMMA4_26B_MTP, ...LLAMA_RUNTIME];
const QWEN38_ARTIFACTS = [QWEN38_27B_Q3KXL, QWEN38_27B_DFLASH2, ...LLAMA_RUNTIME];
const QWEN38_24GB_ARTIFACTS = [QWEN38_27B_Q4KXL, QWEN38_27B_DFLASH2, ...LLAMA_RUNTIME];
const QWEN38_32GB_ARTIFACTS = [QWEN38_27B_Q6K, QWEN38_27B_DFLASH2_Q8, ...LLAMA_RUNTIME];
const GEMMA12_12GB_ARTIFACTS = [GEMMA4_12B_Q4KXL, GEMMA4_12B_MTP, ...LLAMA_RUNTIME];
const GEMMA12_8GB_ARTIFACTS = [GEMMA4_12B_Q3KXL, GEMMA4_12B_MTP, ...LLAMA_RUNTIME];
const BASALT_32GB_ARTIFACTS = [BASALT_PACK_NVFP4, BASALT_LINUX, BASALT_WINDOWS];

export const CATALOGUE: readonly CatalogueRow[] = [
  // ---- NVIDIA 16 GB, MEASURED on the RTX 5080 (16,303 MiB) ----
  {
    id: "basalt-qwen4-35b-16gb",
    name: "Qwen4 35B-A3B on Basalt",
    what: "Qwen4 35B on Basalt, RTX 50-series only",
    runtime: "basalt",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_16GB_MIN,
      // The pack is the 16 GB STQ build; 24 and 32 GB cards have their own packs
      // (research/model-catalogue.md §1), none pinned yet.
      maxVramMB: BAND_24GB_MIN - 1,
      computeCap: { min: "12.0", max: "12.1" },
      // release.json `min_driver` 580 (spikes/basalt-install).
      minDriver: "580",
      blockedDrivers: [
        {
          from: "615",
          below: "615.71.09",
          platforms: ["linux-x64"],
          why: "every reply loops on these drivers (Basalt docs/platforms.md)",
        },
      ],
      // The Linux archive needs GLIBC_2.38 (spikes/basalt-install, probe b).
      minGlibc: "2.38",
      // Beside FIM Basalt keeps 8.3 GB of experts in RAM (spikes S2); with VS Code
      // and rust-analyzer (about 9 GB measured, hardware.ts) a 16 GB box cannot hold it.
      minRamGB: 24,
      // The pack plus the install's 1.97 GB peak (spikes/basalt-install).
      minDiskGB: 31,
    },
    artifacts: BASALT_ARTIFACTS,
    launch: BASALT_LAUNCH,
    ctx: 16384,
    measured: { tokS: 542, source: SPIKES, date: DATE },
    // Windows, tried by hand on the reference RTX 5080 with this launch (desktop
    // on the same card, 4 KB pages): 320-346 tok/s on the setup check's request,
    // 15.2 of 16.3 GB VRAM, no spill. With Ollama's FIM model resident beside it
    // (15.6-15.8 GB, both 100% GPU) it decoded 198-235 tok/s, mean 213; the
    // start order of the two was not controlled.
    measuredOn: { "win32-x64": { tokS: 330, fimTokS: 213, source: BASALT_WINDOWS_SPIKE, date: DATE } },
    // goal M3: Basalt is recommended only after its live J1 passes.
    awaitingLiveCheck: true,
    fim: { tokS: 444, ctx: 16384, launch: BASALT_LAUNCH },
    peakMiB: 15329,
    downloadBytes: sum(BASALT_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...PYPI_HOSTS, ...HF_HOSTS, OLLAMA_REGISTRY],
    rank: 3,
    why: "Qwen4 leads Qwen3.8 on published coding benchmarks, but this 3-bit pack ties it on our compile test (16-18 of 23); first by speed, the fastest measured on an RTX 5080 (542 tok/s on Linux, 444 with autocomplete)",
    licence: "Apache-2.0 (model), MIT (Basalt)",
  },
  {
    id: "gemma4-26b-mtp-16gb",
    name: "Gemma 4 26B + MTP",
    what: "Gemma 4 26B with an MTP draft on llama-server, any recent NVIDIA card with 16 GB",
    runtime: "llama-server",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_16GB_MIN,
      // A bigger card runs the same weights without making room (the 24 GB row).
      maxVramMB: BAND_24GB_MIN - 1,
      // llama.cpp b13435's CUDA 12.8 build, the measured binary: R570+ for
      // Blackwell (runtime-distribution.md, Floor 2).
      minDriver: "570",
      // Official Linux CUDA builds need glibc 2.38 (runtime-distribution.md, Floor 1).
      minGlibc: "2.38",
      // goal.md G5 / m1-surface.md §2.
      minRamGB: 24,
      // 14.06 GB of weights plus the ~0.8 GB runtime.
      minDiskGB: 16,
    },
    artifacts: GEMMA_ARTIFACTS,
    weightMiB: weightMiB(GEMMA4_26B_IQ4XS, GEMMA4_26B_MTP),
    // CPU-only (`-ngl 0`), max of 3 on a Ryzen 9 9950X3D (session-v97/live/m2-cpuonly/README.md).
    cpuOnlyTokS: 21.0,
    launch: llamaGen("gemma4-26b", GEMMA4_26B_IQ4XS, GEMMA4_26B_MTP, 16384, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "5"]),
    ctx: 16384,
    measured: { tokS: 375, source: SPIKES, date: DATE },
    // `-ncmoe 0` does not load beside the FIM server; `-ncmoe 2` fits at 15,411 MiB peak (S2).
    fim: {
      tokS: 286,
      // Ollama 0.30.11 beside `-ncmoe 2` collapsed generation to ~11 tok/s and FIM
      // to 237-829 ms, twice; 0.40.24 held 280-309 tok/s and 21 ms FIM
      // (session-v97/live/m1a-ollamafim/README.md).
      minOllama: "0.40.0",
      ctx: 16384,
      launch: llamaGen("gemma4-26b", GEMMA4_26B_IQ4XS, GEMMA4_26B_MTP, 16384, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "5", "-ncmoe", "2"]),
    },
    peakMiB: 14593,
    downloadBytes: sum(GEMMA_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...HF_HOSTS, OLLAMA_REGISTRY],
    rank: 7,
    why: "Faster, less accurate: behind Qwen3.8 on published coding benchmarks and on our compile test (16 of 23 against 18), at 375 tok/s (286 with autocomplete) on an RTX 5080",
    licence: "Apache-2.0",
  },
  {
    id: "qwen38-27b-dflash2-16gb",
    name: "Qwen3.8 27B + DFlash2",
    what: "Qwen3.8 27B with a DFlash2 draft on llama-server, the strongest on Rust in our test",
    runtime: "llama-server",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_16GB_MIN,
      maxVramMB: BAND_24GB_MIN - 1,
      minDriver: "570",
      minGlibc: "2.38",
      // 100% GPU-resident: its 10 GB RSS is mmap'd file pages, so no RAM gate
      // (research/model-catalogue.md §2, `16gb-low-ram`).
      minDiskGB: 16,
    },
    artifacts: QWEN38_ARTIFACTS,
    weightMiB: weightMiB(QWEN38_27B_Q3KXL, QWEN38_27B_DFLASH2),
    // CPU-only (`-ngl 0`), max of 3 on a Ryzen 9 9950X3D (session-v97/live/m2-cpuonly/README.md).
    cpuOnlyTokS: 9.3,
    launch: llamaGen("qwen38-27b", QWEN38_27B_Q3KXL, QWEN38_27B_DFLASH2, 16384, ["--spec-type", "draft-dflash2", "--spec-draft-n-max", "15"]),
    ctx: 16384,
    // The same S2 bench as its 223 with-FIM figure, so the pair compares like
    // with like (v95's 249 came from a different bench).
    measured: { tokS: 224, source: SPIKES, date: DATE },
    // Every 16K config OOMs beside the FIM server, one of them only on its first
    // request; `-c 8192 -ub 128 -b 128` fits at 15,524 MiB (S2).
    fim: {
      tokS: 223,
      ctx: 8192,
      launch: llamaGen("qwen38-27b", QWEN38_27B_Q3KXL, QWEN38_27B_DFLASH2, 8192, ["--spec-type", "draft-dflash2", "--spec-draft-n-max", "15", "-ub", "128", "-b", "128"]),
    },
    peakMiB: 15019,
    downloadBytes: sum(QWEN38_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...HF_HOSTS, OLLAMA_REGISTRY],
    rank: 5,
    why: "Ahead of Gemma 4 on published coding benchmarks (LiveCodeBench v6 90.3 vs 77.1) and on our compile test (18 of 23, the only one to compile rs-pop-pair), tying the 3-bit Basalt Qwen4 pack; autocomplete costs it half its window, not speed",
    licence: "Apache-2.0",
  },

  // ---- NVIDIA 8/12/24/32 GB bands, UNMEASURED ----
  // The picks of research/model-catalogue.md §1, pinned in
  // research/pins/hf-band-rows.json, launched with the measured rows' flag rules
  // (explicit -ngl/-c/-np, -np 1, the S2 common flags). None was run here: every
  // row is an estimate and its FIM variant's tok/s is unknown.
  {
    id: "qwen38-27b-q4kxl-dflash2-24gb",
    name: "Qwen3.8 27B (Q4) + DFlash2",
    what: "Qwen3.8 27B at 4-bit with a DFlash2 draft on llama-server, with autocomplete beside it, for 24 GB NVIDIA cards",
    runtime: "llama-server",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_24GB_MIN,
      maxVramMB: BAND_32GB_MIN - 1,
      minDriver: "570",
      minGlibc: "2.38",
      minDiskGB: 20,
    },
    artifacts: QWEN38_24GB_ARTIFACTS,
    weightMiB: weightMiB(QWEN38_27B_Q4KXL, QWEN38_27B_DFLASH2),
    launch: llamaGen("qwen38-27b", QWEN38_27B_Q4KXL, QWEN38_27B_DFLASH2, 16384, ["--spec-type", "draft-dflash2", "--spec-draft-n-max", "15"]),
    ctx: 16384,
    // research §1: FIM fits, ESTIMATE about 21.4 of 23.5 GiB.
    fim: {
      tokS: undefined,
      ctx: 16384,
      launch: llamaGen("qwen38-27b", QWEN38_27B_Q4KXL, QWEN38_27B_DFLASH2, 16384, ["--spec-type", "draft-dflash2", "--spec-draft-n-max", "15"]),
    },
    downloadBytes: sum(QWEN38_24GB_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...HF_HOSTS, OLLAMA_REGISTRY],
    rank: 4,
    why: "Estimate: Qwen3.8, ahead of Gemma 4 on published coding benchmarks and best on Rust in our test, at 4-bit (about 195 tok/s on a 4090 by bandwidth arithmetic); not run on a 24 GB card yet",
    licence: "Apache-2.0",
  },
  // Kept beside Qwen3.8 on 24 GB as the faster, less accurate choice, ranked
  // after it by the intelligence order (G1): the measured 16 GB Gemma weights
  // and launch, which a 24 GB card holds beside FIM with no `-ncmoe` (14,593 MiB
  // alone plus the 1,360 MiB FIM server, spikes S1/S2).
  {
    id: "gemma4-26b-mtp-24gb",
    name: "Gemma 4 26B + MTP",
    what: "Gemma 4 26B with an MTP draft on llama-server, with autocomplete beside it, for 24 GB NVIDIA cards",
    runtime: "llama-server",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_24GB_MIN,
      maxVramMB: BAND_32GB_MIN - 1,
      minDriver: "570",
      minGlibc: "2.38",
      minDiskGB: 16,
    },
    artifacts: GEMMA_ARTIFACTS,
    weightMiB: weightMiB(GEMMA4_26B_IQ4XS, GEMMA4_26B_MTP),
    launch: llamaGen("gemma4-26b", GEMMA4_26B_IQ4XS, GEMMA4_26B_MTP, 16384, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "5"]),
    ctx: 16384,
    fim: {
      tokS: undefined,
      ctx: 16384,
      launch: llamaGen("gemma4-26b", GEMMA4_26B_IQ4XS, GEMMA4_26B_MTP, 16384, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "5"]),
    },
    downloadBytes: sum(GEMMA_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...HF_HOSTS, OLLAMA_REGISTRY],
    rank: 6,
    why: "Estimate, faster, less accurate: behind Qwen3.8 on published coding benchmarks and 16 of 23 against its 18 on our compile test; the configuration measured at 375 tok/s on a 16 GB RTX 5080, which a 24 GB card holds with autocomplete and no offload",
    licence: "Apache-2.0",
  },
  {
    id: "qwen38-27b-q6k-dflash2-32gb",
    name: "Qwen3.8 27B (Q6) + DFlash2",
    what: "Qwen3.8 27B at 6-bit with an 8-bit DFlash2 draft on llama-server, with autocomplete beside it, for 32 GB NVIDIA cards",
    runtime: "llama-server",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_32GB_MIN,
      minDriver: "570",
      minGlibc: "2.38",
      minDiskGB: 26,
    },
    artifacts: QWEN38_32GB_ARTIFACTS,
    weightMiB: weightMiB(QWEN38_27B_Q6K, QWEN38_27B_DFLASH2_Q8),
    launch: llamaGen("qwen38-27b", QWEN38_27B_Q6K, QWEN38_27B_DFLASH2_Q8, 16384, ["--spec-type", "draft-dflash2", "--spec-draft-n-max", "15"]),
    ctx: 16384,
    fim: {
      tokS: undefined,
      ctx: 16384,
      launch: llamaGen("qwen38-27b", QWEN38_27B_Q6K, QWEN38_27B_DFLASH2_Q8, 16384, ["--spec-type", "draft-dflash2", "--spec-draft-n-max", "15"]),
    },
    downloadBytes: sum(QWEN38_32GB_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...HF_HOSTS, OLLAMA_REGISTRY],
    rank: 2,
    why: "Estimate: Qwen3.8, ahead of Gemma 4 on published coding benchmarks and best on Rust in our test, at near-full precision on the runtime every llama-server number here was measured on; not run on a 32 GB card yet",
    licence: "Apache-2.0",
  },
  {
    id: "basalt-qwen4-35b-nvfp4-32gb",
    name: "Qwen4 35B-A3B NVFP4 on Basalt",
    what: "Qwen4 35B at NVFP4 precision on Basalt, RTX 5090 class only",
    runtime: "basalt",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_32GB_MIN,
      computeCap: { min: "12.0", max: "12.1" },
      minDriver: "580",
      blockedDrivers: [
        {
          from: "615",
          below: "615.71.09",
          platforms: ["linux-x64"],
          why: "every reply loops on these drivers (Basalt docs/platforms.md)",
        },
      ],
      minGlibc: "2.38",
      // The 34.4 GB pack exceeds a 32 GB card, so some experts live in RAM, as on the 16 GB row.
      minRamGB: 24,
      minDiskGB: 37,
    },
    artifacts: BASALT_32GB_ARTIFACTS,
    launch: basaltLaunch(BASALT_PACK_NVFP4),
    ctx: 16384,
    awaitingLiveCheck: true,
    fim: { tokS: undefined, ctx: 16384, launch: basaltLaunch(BASALT_PACK_NVFP4) },
    downloadBytes: sum(BASALT_32GB_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...PYPI_HOSTS, ...HF_HOSTS, OLLAMA_REGISTRY],
    // Smartest by the intelligence order (G1); it still sorts after Qwen3.8 Q6
    // while `awaitingLiveCheck` holds (G2), so the unverified pack does not lead.
    rank: 1,
    why: "Estimate: Qwen4, ahead of Qwen3.8 on published coding benchmarks, at 4-bit NVFP4 where its lead should survive; this pack is unmeasured and its format is not verified against Basalt v0.8.0",
    licence: "Apache-2.0 (model), MIT (Basalt)",
  },
  {
    id: "gemma4-12b-mtp-12gb",
    name: "Gemma 4 12B + MTP",
    what: "Gemma 4 12B with an MTP draft on llama-server, with autocomplete beside it, for 12 GB NVIDIA cards",
    runtime: "llama-server",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_12GB_MIN,
      maxVramMB: BAND_16GB_MIN - 1,
      minDriver: "570",
      minGlibc: "2.38",
      minDiskGB: 9,
    },
    artifacts: GEMMA12_12GB_ARTIFACTS,
    weightMiB: weightMiB(GEMMA4_12B_Q4KXL, GEMMA4_12B_MTP),
    launch: llamaGen("gemma4-12b", GEMMA4_12B_Q4KXL, GEMMA4_12B_MTP, 16384, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "5"]),
    ctx: 16384,
    // research §1: FIM fits, ESTIMATE about 10.5 GB.
    fim: {
      tokS: undefined,
      ctx: 16384,
      launch: llamaGen("gemma4-12b", GEMMA4_12B_Q4KXL, GEMMA4_12B_MTP, 16384, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "5"]),
    },
    downloadBytes: sum(GEMMA12_12GB_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...HF_HOSTS, OLLAMA_REGISTRY],
    rank: 8,
    why: "Estimate: research's pick for any 12 GB card, leaving room for autocomplete (LiveCodeBench v6 72.0 on its card); not run on our compile test yet",
    licence: "Apache-2.0",
  },
  {
    id: "gemma4-12b-mtp-8gb",
    name: "Gemma 4 12B (Q3) + MTP",
    what: "Gemma 4 12B at 3-bit with an MTP draft on llama-server and an 8K window, for 8 GB NVIDIA cards; no room for autocomplete",
    runtime: "llama-server",
    gates: {
      platforms: NVIDIA_PLATFORMS,
      minVramMB: BAND_8GB_MIN,
      maxVramMB: BAND_12GB_MIN - 1,
      minDriver: "570",
      minGlibc: "2.38",
      minDiskGB: 8,
    },
    artifacts: GEMMA12_8GB_ARTIFACTS,
    weightMiB: weightMiB(GEMMA4_12B_Q3KXL, GEMMA4_12B_MTP),
    launch: llamaGen("gemma4-12b", GEMMA4_12B_Q3KXL, GEMMA4_12B_MTP, 8192, ["--spec-type", "draft-mtp", "--spec-draft-n-max", "5"]),
    ctx: 8192,
    downloadBytes: sum(GEMMA12_8GB_ARTIFACTS),
    hosts: [...GITHUB_HOSTS, ...HF_HOSTS],
    rank: 9,
    why: "Estimate: research's first pick for 8 GB, function generation where today there is none; quality at 3-bit is unmeasured",
    licence: "Apache-2.0",
  },

  // ---- Apple Silicon on Ollama (MLX), UNMEASURED ----
  // Tags and sizes PROVEN from registry manifests (research/model-catalogue.md
  // §1, Apple Silicon); sizes are those GB figures in bytes. MLX is the default
  // engine from Ollama 0.40.0 and DFlash2 on MLX from 0.40.12
  // (runtime-distribution.md §1). No Mac was measured, so every row is an estimate.
  {
    id: "mac-qwen4-35b-dflash2-64gb",
    name: "Qwen4 35B-A3B + DFlash2 (MLX)",
    what: "Qwen4 35B on Ollama's MLX engine with a DFlash2 draft, for Macs with 64 GB or more",
    runtime: "ollama",
    gates: { platforms: ["darwin-arm64"], minRamGB: 64, minDiskGB: 39 },
    artifacts: [],
    ollamaTag: "qwen4:35b-a3b-dflash2-nvfp4",
    think: false,
    ollamaMinVersion: "0.40.12",
    launch: [],
    ctx: 16384,
    fim: { tokS: undefined, ctx: 16384, launch: [] },
    downloadBytes: 36_680_000_000,
    hosts: [OLLAMA_REGISTRY],
    rank: 10,
    why: "Estimate: Qwen4, ahead of Qwen3.8 on published coding benchmarks, as a stock Ollama tag; at 36.7 GB it is borderline on a 48 GB Mac, so 64 GB and up",
    licence: "Apache-2.0",
  },
  {
    id: "mac-qwen38-27b-dflash2-32gb",
    name: "Qwen3.8 27B + DFlash2 (MLX)",
    what: "Qwen3.8 27B on Ollama's MLX engine with a DFlash2 draft, for Macs with 32 GB or more",
    runtime: "ollama",
    gates: { platforms: ["darwin-arm64"], minRamGB: 32, minDiskGB: 22 },
    artifacts: [],
    ollamaTag: "qwen3.8:27b-dflash2-nvfp4",
    think: false,
    ollamaMinVersion: "0.40.12",
    launch: [],
    ctx: 16384,
    fim: { tokS: undefined, ctx: 16384, launch: [] },
    downloadBytes: 19_440_000_000,
    hosts: [OLLAMA_REGISTRY],
    rank: 11,
    why: "Estimate: Qwen3.8, ahead of Gemma 4 on published coding benchmarks and best on Rust in our NVIDIA test, with the speculative draft today's Mac tag lacks",
    licence: "Apache-2.0",
  },
  {
    id: "mac-gemma4-26b-24gb",
    name: "Gemma 4 26B (MLX)",
    what: "Gemma 4 26B on Ollama's MLX engine, for Macs with 24 GB; no room for autocomplete",
    runtime: "ollama",
    gates: { platforms: ["darwin-arm64"], minRamGB: 24, minDiskGB: 18 },
    artifacts: [],
    ollamaTag: "gemma4:26b-nvfp4",
    think: false,
    ollamaMinVersion: "0.40.0",
    launch: [],
    ctx: 16384,
    downloadBytes: 16_150_000_000,
    hosts: [OLLAMA_REGISTRY],
    rank: 12,
    why: "Estimate, faster, less accurate: behind Qwen3.8 on published coding benchmarks; a mixture-of-experts model with 3.8B active, and 16 GB fits a 24 GB Mac where today's 19.4 GB tag may not",
    licence: "Apache-2.0",
  },
  {
    id: "mac-gemma4-12b-16gb",
    name: "Gemma 4 12B (MLX)",
    what: "Gemma 4 12B on Ollama's MLX engine, with autocomplete, for Macs with 16 GB",
    runtime: "ollama",
    gates: { platforms: ["darwin-arm64"], minRamGB: 16, minDiskGB: 10 },
    artifacts: [],
    ollamaTag: "gemma4:12b-mlx",
    think: false,
    ollamaMinVersion: "0.40.0",
    launch: [],
    ctx: 16384,
    fim: { tokS: undefined, ctx: 16384, launch: [] },
    downloadBytes: 7_710_000_000,
    hosts: [OLLAMA_REGISTRY],
    rank: 13,
    why: "Estimate: the smartest model that fits a 16 GB Mac with room for autocomplete (LiveCodeBench v6 72.0 on its card); the chip's bandwidth sets its speed more than RAM does",
    licence: "Apache-2.0",
  },
];

/** The artifacts a machine with this platform key downloads (A2). */
export function artifactsFor(row: CatalogueRow, platform: string): Artifact[] {
  return row.artifacts.filter((a) => a.platform === undefined || a.platform === platform);
}

/** What this platform downloads for the row. */
export function downloadBytesFor(row: CatalogueRow, platform: string): number {
  return row.artifacts.length === 0 ? row.downloadBytes : sum(artifactsFor(row, platform));
}

/** The measured FIM artifact: qwen2.5-coder 1.5B base Q4_K_M, the Ollama blob
 *  every S1/S2 number used (goal G6). Sourced first from a local Ollama blob
 *  verified by sha256, then the registry blob (anonymous fetch to be confirmed in
 *  M2). Launch: the S2 FIM server, 1,360 MiB. */
export const FIM_ROW: {
  id: string;
  sha256: string;
  sizeBytes: number;
  ollamaTag: string;
  registryBlobUrl: string;
  launch: string[];
  /** The FIM model's file name in a guide's models folder (session-v97 C3). */
  file: string;
  /** The FIM model as a pinned store artifact: the registry blob, by digest. The
   *  registry redirects to a signed R2 URL (research/pins/registry-fim-blob.md);
   *  the store re-requests this URL on every resume. */
  artifact: Artifact;
} = {
  id: "qwen2.5-coder-1.5b-base-q4km",
  sha256: "6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e",
  sizeBytes: 986_048_512,
  ollamaTag: "qwen2.5-coder:1.5b-base",
  registryBlobUrl:
    "https://registry.ollama.ai/v2/library/qwen2.5-coder/blobs/sha256:6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e",
  // The spike loaded the Ollama blob by its blob file name.
  launch: [
    "-m", "sha256-6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e",
    "--alias", "fim", "-c", "4096", "-np", "1", "-ngl", "999", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0",
  ],
  file: "qwen2.5-coder-1.5b-base-q4_k_m.gguf",
  artifact: {
    url: "https://registry.ollama.ai/v2/library/qwen2.5-coder/blobs/sha256:6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e",
    commit: "sha256:6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e",
    sizeBytes: 986_048_512,
    sha256: "6a77366395772462c84f0c4d226ac404674327cbe78c01e4391cc7e0c698851e",
    file: "qwen2.5-coder-1.5b-base-q4_k_m.gguf",
  },
};

/** The llama.cpp runtime archives one platform downloads (binary first, then cudart). */
export function llamaRuntimeArtifacts(platform: string): Artifact[] {
  return LLAMA_RUNTIME.filter((a) => a.platform === platform);
}

/** Where the llama.cpp runtime artifacts' pins came from, and per-platform facts
 *  a guide needs. b13435 is the build every llama-server number was measured on
 *  (spikes/bin/env.sh, session-v95 report.md), with its CUDA 12.8 runtime on
 *  Linux. Windows builds are CUDA 12.4 or 13.5 only; 13.5 carries Blackwell code
 *  and CUDA 13 needs R580+ (research/runtime-distribution.md). */
export const LLAMA_CPP_RELEASE: {
  tag: string;
  page: string;
  source: string;
  builds: Readonly<Record<string, { exe: string; minDriver: string; minComputeCap?: string }>>;
} = {
  tag: LLAMA_TAG,
  page: `https://github.com/ggml-org/llama.cpp/releases/tag/${LLAMA_TAG}`,
  source: LLAMA_PINS,
  builds: {
    "linux-x64": { exe: "llama-server", minDriver: "570" },
    // CUDA 13.5 ships no code for compute capability below 7.5, and 7.5 only
    // as PTX that needs a newer driver (review-m1a #3); 8.6 is the oldest
    // architecture the Windows archive carries native code for.
    "win32-x64": { exe: "llama-server.exe", minDriver: "580", minComputeCap: "8.6" },
  },
};

/** The driver a llama-server row needs on this platform: the row's own floor or
 *  the pinned build's CUDA floor, whichever is higher. Other runtimes: the row's. */
export function driverFloor(row: CatalogueRow, key: string): string | undefined {
  const own = row.gates.minDriver;
  const build = row.runtime === "llama-server" ? LLAMA_CPP_RELEASE.builds[key] : undefined;
  if (!build) {
    return own;
  }
  return own === undefined || !versionAtLeast(own, build.minDriver) ? build.minDriver : own;
}

/** The Ollama an Ollama option needs to RUN its tag: the row's floor, or its
 *  autocomplete variant's when that runs too and is higher. Running, not
 *  pulling: the registry serves a tag to any client, so an old Ollama downloads
 *  a model it cannot load. */
export function ollamaFloor(row: CatalogueRow, autocomplete: boolean): string | undefined {
  const own = row.ollamaMinVersion;
  const fim = autocomplete ? row.fim?.minOllama : undefined;
  if (fim === undefined) {
    return own;
  }
  return own === undefined || !versionAtLeast(own, fim) ? fim : own;
}

/** What Basalt's Python side needs (spikes/basalt-install steps 3a-3c). uv is
 *  checked against the `.sha256` file published beside it. */
export const BASALT_PYTHON = {
  uvVersion: "0.14.0",
  python: "3.12",
  cublasWheel: "nvidia-cublas==13.0.2.14",
  /** Basalt's minisign public key, pinned in its docs (spikes/basalt-install finding 1). */
  minisignKey: "RWRhA2IaIZdjqpYwsI09d0kn79OedZqql6BE0BIpxuM49IRvLdET+a65",
} as const;

const SHA256_RE = /^[0-9a-f]{64}$/;

function urlHost(url: string): string | undefined {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

function argValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function versionAtLeast(v: string | undefined, floor: string): boolean {
  if (v === undefined) {
    return false;
  }
  const a = v.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const b = floor.split(".").map((p) => Number.parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) {
      return x > y;
    }
  }
  return true;
}

function checkLlamaLaunch(id: string, label: string, launch: readonly string[], ctx: number, out: string[]): void {
  for (const flag of ["-ngl", "-c", "-np"]) {
    if (!launch.includes(flag)) {
      out.push(`${id}: ${label} launch lacks ${flag} (every launch passes -ngl, -c and -np explicitly)`);
    }
  }
  const c = argValue(launch, "-c");
  if (c !== undefined && Number(c) !== ctx) {
    out.push(`${id}: ${label} launch has -c ${c} but its ctx is ${ctx}`);
  }
}

/** Binding is the launcher's job (`loopbackArgs`), so a launch never names a
 *  host or port; and every model file it names is one of the row's weights. */
function checkLaunchShape(row: CatalogueRow, label: string, launch: readonly string[], out: string[]): void {
  if (launch.includes("--host") || launch.includes("--port")) {
    out.push(`${row.id}: ${label} launch sets --host/--port; the launcher binds 127.0.0.1`);
  }
  const files = new Set(row.artifacts.filter((a) => a.platform === undefined).map((a) => a.file));
  for (const flag of ["-m", "--model", "--spec-draft-model", "-md"]) {
    const v = argValue(launch, flag);
    if (v !== undefined && !files.has(v)) {
      out.push(`${row.id}: ${label} launch ${flag} ${v} is not one of the row's model artifacts`);
    }
  }
}

/** [] = valid; else one message per defect. */
export function validateCatalogue(rows: readonly CatalogueRow[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const id = row.id || "(no id)";
    if (!row.id) {
      out.push("a row has no id");
    } else if (seen.has(row.id)) {
      out.push(`${id}: duplicate id`);
    }
    seen.add(row.id);

    if (typeof row.rank !== "number" || !Number.isFinite(row.rank)) {
      out.push(`${id}: no rank`);
    }
    if (typeof row.why !== "string" || row.why.trim() === "") {
      out.push(`${id}: no why`);
    }
    if (!Array.isArray(row.gates?.platforms) || row.gates.platforms.length === 0) {
      out.push(`${id}: no platforms`);
    }
    if (row.measured !== undefined) {
      if (typeof row.measured.source !== "string" || row.measured.source.trim() === "") {
        out.push(`${id}: measured.source is empty`);
      }
      if (!(row.measured.tokS > 0)) {
        out.push(`${id}: measured.tokS is not positive`);
      }
    }
    if (row.fim !== undefined) {
      if (row.fim.ctx > row.ctx) {
        out.push(`${id}: FIM variant ctx ${row.fim.ctx} exceeds the row's ctx ${row.ctx}`);
      }
      if (!row.hosts.includes(OLLAMA_REGISTRY)) {
        out.push(`${id}: has a FIM variant but does not list ${OLLAMA_REGISTRY} in hosts`);
      }
    }

    const managed = row.runtime !== "ollama";
    if (managed) {
      // A2: every platform the row is offered on gets its own pinned runtime.
      for (const platform of row.gates.platforms ?? []) {
        if (!row.artifacts.some((a) => a.platform === platform)) {
          out.push(`${id}: no runtime artifact pinned for ${platform}`);
        }
      }
      for (const a of row.artifacts) {
        if (a.platform !== undefined && !(row.gates.platforms ?? []).includes(a.platform)) {
          out.push(`${id}: artifact ${a.file} is for ${a.platform}, which the row is not offered on`);
        }
      }
      if (row.artifacts.filter((a) => a.platform === undefined).length === 0) {
        out.push(`${id}: managed row has no model artifact`);
      }
      checkLaunchShape(row, "gen", row.launch, out);
      if (row.fim) {
        checkLaunchShape(row, "FIM-variant", row.fim.launch, out);
      }
    } else if (!row.ollamaTag) {
      out.push(`${id}: ollama row has no ollamaTag`);
    }

    for (const a of row.artifacts) {
      if (typeof a.sha256 !== "string" || !SHA256_RE.test(a.sha256)) {
        out.push(`${id}: artifact ${a.file} sha256 is not 64 lowercase hex`);
      }
      if (!Number.isInteger(a.sizeBytes) || a.sizeBytes <= 0) {
        out.push(`${id}: artifact ${a.file} size is not a positive integer`);
      }
      const host = urlHost(a.url);
      if (host === undefined) {
        out.push(`${id}: artifact ${a.file} url does not parse`);
      } else if (!row.hosts.includes(host)) {
        out.push(`${id}: artifact ${a.file} host ${host} is not in hosts`);
      }
      // A huggingface URL must resolve at its pinned commit, never at a branch.
      if (host === "huggingface.co" && (!a.commit || !a.url.includes(`/resolve/${a.commit}/`))) {
        out.push(`${id}: artifact ${a.file} url is not pinned to a commit`);
      }
    }
    if (row.artifacts.length > 0) {
      const total = sum(row.artifacts);
      if (row.downloadBytes !== total) {
        out.push(`${id}: downloadBytes ${row.downloadBytes} is not the artifact sum ${total}`);
      }
    } else if (!(row.downloadBytes > 0)) {
      out.push(`${id}: downloadBytes is not positive`);
    }

    if (row.runtime === "llama-server") {
      checkLlamaLaunch(id, "gen", row.launch, row.ctx, out);
      if (row.fim) {
        checkLlamaLaunch(id, "FIM-variant", row.fim.launch, row.fim.ctx, out);
      }
    }

    if (row.runtime === "basalt") {
      const cc = row.gates.computeCap;
      const ccOk = cc !== undefined && cc.min.split(".")[0] === "12" && cc.max !== undefined && cc.max.split(".")[0] === "12";
      if (!ccOk) {
        out.push(`${id}: Basalt row must gate on compute capability 12.x`);
      }
      if (!versionAtLeast(row.gates.minDriver, "580")) {
        out.push(`${id}: Basalt row must gate on driver 580 or newer`);
      }
      if (!versionAtLeast(row.gates.minGlibc, "2.38")) {
        out.push(`${id}: Basalt row must gate on glibc 2.38 or newer`);
      }
      const mc = argValue(row.launch, "--max-context");
      if (mc !== undefined && Number(mc) !== row.ctx) {
        out.push(`${id}: launch has --max-context ${mc} but its ctx is ${row.ctx}`);
      }
    }
  }
  return out;
}
