// Preloaded into every node process of a test run (via NODE_OPTIONS, see
// test-unit.mjs). On Windows a console child spawned without `windowsHide`
// opens a visible console window, and a unit run spawns hundreds: one per
// test file from the runner, plus every cargo, tsc and git a test starts.
// The frozen blind tests cannot be edited to pass the option, so it is
// forced here instead. Elsewhere the option is ignored, so this is a no-op.
"use strict";

if (process.platform === "win32") {
  const cp = require("node:child_process");
  const { syncBuiltinESMExports } = require("node:module");

  // spawn, exec, execFile and fork, the runner's own included, all end here.
  const asyncSpawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function (options) {
    return asyncSpawn.call(this, { ...options, windowsHide: true });
  };

  // The sync family does not go through ChildProcess, so wrap each export.
  // execSync(cmd, opts); spawnSync/execFileSync(file, args?, opts?).
  const hide = (opts) => ({ ...(opts && typeof opts === "object" ? opts : {}), windowsHide: true });
  const execSync = cp.execSync;
  cp.execSync = (cmd, opts) => execSync(cmd, hide(opts));
  for (const name of ["spawnSync", "execFileSync"]) {
    const original = cp[name];
    cp[name] = (file, args, opts) =>
      Array.isArray(args) ? original(file, args, hide(opts)) : original(file, hide(args));
  }
  syncBuiltinESMExports();
}
