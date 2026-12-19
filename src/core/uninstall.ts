// `vscode:uninstall` (session-v97 M2c, m2-surface.md F8): VS Code runs
// `node ./dist/uninstall.js` once an uninstalled extension is fully removed,
// with no extension host and no `vscode` API. It drops this editor's
// registration from the shared store's manifest (and its managed record) and
// deletes the objects no other editor still lists. Another editor's registrations keep their files (C7).
//
// It never throws and always exits 0: an uninstall hook that fails is reported
// by nobody, and a non-zero exit gains nothing. Every outcome goes to stderr.

import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectGarbage, defaultStoreDir, editorIdFor, recordPath, unregister } from "./store";

export interface UninstallDeps {
  /** The extension's folder. Default: the parent of this bundle's `dist/`. */
  extensionPath?: string;
  storeDir?: string;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

export async function runUninstall(deps: UninstallDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    const extensionPath = deps.extensionPath ?? path.dirname(__dirname);
    const env = deps.env ?? process.env;
    const storeDir = deps.storeDir ?? defaultStoreDir(env, process.platform, os.homedir());
    const editorId = editorIdFor(extensionPath);
    log(`[store] uninstall: editor ${editorId} (${path.dirname(extensionPath)}), store ${storeDir}`);
    if (!existsSync(storeDir)) {
      // Never set up a managed model: nothing to drop, and no folder is created.
      log("[store] uninstall: no store, nothing to remove");
      return;
    }
    await unregister(storeDir, editorId, undefined, { log });
    // This editor's managed record (F13) goes with it.
    await rm(recordPath(storeDir, editorId), { force: true });
    const { removed, freedBytes } = await collectGarbage(storeDir, { log });
    log(`[store] uninstall: removed ${removed.length} item(s), freed ${freedBytes} bytes`);
  } catch (err) {
    log(`[store] uninstall failed, nothing more removed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

if (require.main === module) {
  void runUninstall().finally(() => {
    process.exitCode = 0;
  });
}
