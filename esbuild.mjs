import * as esbuild from "esbuild";
import { readFileSync } from "node:fs";

const watch = process.argv.includes("--watch");
// `vscode:prepublish` (the packaged build) passes --release: the supervisor
// bundle then ignores every COLUMN80_SUPERVISOR_TEST_* variable (m2-surface E6).
const release = process.argv.includes("--release");

const options = {
  entryPoints: ["src/vscode/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: true,
  minify: !watch,
  // The window side of the supervisor reads it too (rendezvous.ts): the
  // window and the supervisor it starts must agree on test hooks.
  define: { __RELEASE__: JSON.stringify(release) },
};

// session-v97 M2b: the per-user model-server supervisor, a detached process a
// window starts with VS Code's own runtime (`process.execPath` +
// ELECTRON_RUN_AS_NODE=1). Core only: it never sees `vscode`. Its `hello`
// carries the extension version it was built from.
const supervisor = {
  entryPoints: ["src/core/supervisor/main.ts"],
  bundle: true,
  outfile: "dist/supervisor.js",
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: true,
  minify: !watch,
  define: {
    __COLUMN80_VERSION__: JSON.stringify(JSON.parse(readFileSync("package.json", "utf8")).version),
    __RELEASE__: JSON.stringify(release),
  },
};

// session-v97 M2c: `vscode:uninstall` runs this with plain node once the
// extension is removed. Core only, no `vscode`: it drops this editor's store
// registration and collects garbage.
const uninstall = {
  entryPoints: ["src/core/uninstall.ts"],
  bundle: true,
  outfile: "dist/uninstall.js",
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: true,
  minify: !watch,
};

// The VS Code integration tier drives the REAL transports inside a real
// extension host, so it needs them as CJS with `vscode` left external for the
// host to supply. A stdin entry keeps the tier's re-export list out of src/,
// where it would read as production surface.
const productSurface = {
  stdin: {
    contents: [
      `export { extractorFor } from "./src/vscode/extractors";`,
      `export { findTypeAnchorInText, pyFindTypeAnchorInText, goFindTypeAnchorInText } from "./src/core/fimWholeBlock";`,
      `export { renderMemberSignatures } from "./src/core/extraction";`,
      `export { INJECTION_DEADLINE_MS } from "./src/core/completionService";`,
      `export { ARG_TYPE_DEADLINE_MARGIN_MS, ARG_TYPE_MIN_BUDGET_MS, argTypeMinBudgetMs, MAX_ARG_TYPES, resolveArgTypesInBudget } from "./src/core/argTypeSurface";`,
      `export { argumentTypeNames, lineCommentFor, memberSiteFor, narrowToPartial, renderFimCandidates } from "./src/core/fimInject";`,
      // session-v32 item 1: the doc-comment attachment pass decides which symbol
      // EVERY gesture aims at, and whether a doc comment sits inside a symbol's
      // range is decided by the language server. Headless fixtures encode what
      // the servers were measured to do; only the tier can catch them drifting.
      `export { resolveFunctionAtCursor, resolveBlockAtCursor } from "./src/vscode/fnGen";`,
      // session-v61: the criticize rubric. The tier grades ONE thing headless
      // tests cannot reach - the span a live language server returns, fed to
      // the real slicer. A slice that begins at the declaration head reads 29%
      // of documented Rust functions as undocumented, and this session's rig
      // hit that twice against fixtures. Only a real server can say whether the
      // product's own span still walks up to the doc comment.
      `export { sliceFunction } from "./src/core/criticizeSlice";`,
      `export { scoreFunction, signatureLevel, DEFAULT_ELEVATION } from "./src/core/criticizeScore";`,
      `export { criticizeLangFor } from "./src/core/criticizeLang";`,
      `export { renderScorecard, HONEST_CONTRACT } from "./src/core/criticizeRender";`,
      `export { CRITIQUE_PREFIX, RUBRIC_SIZE, NO_FUNCTION_REASON, unregisteredLanguageReason, unregisteredLanguageToast } from "./src/core/criticizeGesture";`,
      // session-v64 phase 4: the arms cannot be measured inside an extension
      // host - five arms, three runs, two model classes - so the host's job is
      // to CAPTURE the context once and let the arms run offline. These are
      // exactly the pieces `runCriticize` assembles, exported so the capture
      // rig reproduces the product's own assembly rather than a hand-built copy
      // of it, which is the circular measurement session-v37 wrote up.
      `export { cardInDocumentLines, explainableRows, scoringView, viewLineAtOrAfter, viewLineAtOrBefore } from "./src/core/criticizeGesture";`,
      `export { VOICE_PARTS } from "./src/core/criticizeVoice";`,
      `export { FIX_ARMS, FIX_SHIPPED_ARM, buildFixPrompt } from "./src/core/criticizeFix";`,
      `export { buildFixContext } from "./src/vscode/criticize";`,
      `export { resolvePrefill } from "./src/vscode/fnGen";`,
      // session-v64 phase 15: the resolved-reach block. Only a live language
      // server can say where a name is defined, so the capture rig has to run it
      // in the host exactly as the gesture does, for the same reason the type
      // shapes are captured rather than computed.
      `export { reachQueries } from "./src/core/criticizeReach";`,
      `export { resolveReach } from "./src/vscode/criticizeReachResolver";`,
      // session-v75: the tighten gates. The proposer's arms are measured
      // offline, but what the DELTA gate and the EXISTENCE gate then do with a
      // reply is decided by a live symbol provider, so the gate rig drives the
      // real command function inside a host with a replay transport. A headless
      // fake provider would be measuring the fake.
      `export { tightenDocComment, defaultQuerySymbols, TIGHTEN_QUERY_BUDGET, TIGHTEN_SWEEP_CAP } from "./src/vscode/tightenDocComment";`,
      `export { PROPOSER_SPAN_CAP, assembleProposerPrompt, parseProposerReply } from "./src/core/tightenProposer";`,
      `export { prefillLangFor, resolveFunctionAtCursor as v75ResolveFunction } from "./src/vscode/fnGen";`,
    ].join("\n"),
    resolveDir: ".",
    loader: "ts",
  },
  bundle: true,
  outfile: "test-vscode/.build/product.js",
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node18",
};

if (watch) {
  // Both bundles, or the integration tier grades a frozen copy of src/ for as
  // long as the watch runs.
  const ctxs = await Promise.all([options, supervisor, uninstall, productSurface].map((o) => esbuild.context(o)));
  await Promise.all(ctxs.map((c) => c.watch()));
  console.log("watching...");
} else {
  await esbuild.build(options);
  await esbuild.build(supervisor);
  await esbuild.build(uninstall);
  await esbuild.build(productSurface);
  console.log("build complete");
}
