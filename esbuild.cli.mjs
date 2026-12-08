// The VS-Code-free CLI bundle. Deliberately separate from esbuild.mjs: the
// extension build marks "vscode" external and ships dist/extension.js, while
// this build bundles every module the CLI/daemon actually imports and leaves
// NO "vscode" external, so an accidental editor import fails the build
// instead of silently producing a bundle that cannot run.
import * as esbuild from "esbuild";
import * as fs from "fs";
import * as path from "path";

const entry = (source, outfile) => ({
  entryPoints: [source],
  bundle: true,
  outfile,
  format: "cjs",
  platform: "node",
  target: "node22",
  sourcemap: true,
});

const options = [
  // The executable. The banner is the shebang: `npm run build:cli` then
  // `./dist/c80.cjs …` works without a chmod step.
  {
    ...entry("src/cli/c80.ts", "dist/c80.cjs"),
    banner: { js: "#!/usr/bin/env node" },
  },
];

// Daemon/worker entries land in phase 2. Build them the moment they exist so
// this script never grows per-phase conditionals.
for (const [source, outfile] of [
  ["src/cli/c80d.ts", "dist/c80d.cjs"],
  ["src/cli/tsWorker.ts", "dist/tsWorker.cjs"],
]) {
  if (fs.existsSync(source)) {
    options.push(entry(source, outfile));
  }
}

await Promise.all(options.map((o) => esbuild.build(o)));
// The executable must be runnable when invoked directly on POSIX hosts.
try {
  fs.chmodSync(path.resolve("dist/c80.cjs"), 0o755);
} catch {
  // Windows has no executable bit; npm's bin shim handles it.
}
console.log("cli build complete");
