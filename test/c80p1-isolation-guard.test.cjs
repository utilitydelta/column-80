// Implementer-side test for the zero-VS-Code guard that `typecheck:cli` now
// runs (`scripts/check-cli-isolation.mjs`).
//
// The blind suite proves the BUILT bundle has no runtime vscode reference.
// This locks the second half of the invariant: a TYPE-ONLY `import ... from
// "vscode"` is erased by esbuild and would otherwise pass every build check.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..");
const SCRIPT = path.join(REPO, "scripts", "check-cli-isolation.mjs");

const scratch = [];
test.after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

const mkTmp = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80p1-iso-")));
  scratch.push(root);
  return root;
};

const run = (dir) =>
  spawnSync(process.execPath, [SCRIPT, dir], { cwd: REPO, encoding: "utf8", timeout: 30000 });

test("isolation guard: a type-only `import ... from \"vscode\"` fails the scan", () => {
  const dir = mkTmp();
  fs.writeFileSync(
    path.join(dir, "bad.ts"),
    'import type * as vscode from "vscode";\nexport type X = vscode.Uri;\n',
  );
  const res = run(dir);
  assert.strictEqual(res.status, 1, `the guard must fail; stdout=${res.stdout} stderr=${res.stderr}`);
  assert.match(res.stderr, /bad\.ts/);
});

test("isolation guard: a vscode-shaped comment does not trip the scan, and a clean tree passes", () => {
  const dir = mkTmp();
  fs.writeFileSync(path.join(dir, "ok.ts"), '// never import from "vscode" here\nexport const x = 1;\n');
  const res = run(dir);
  assert.strictEqual(res.status, 0, `a comment is not an import; stdout=${res.stdout} stderr=${res.stderr}`);
});

test("isolation guard: the real CLI tree is clean", () => {
  const res = spawnSync(process.execPath, [SCRIPT], { cwd: REPO, encoding: "utf8", timeout: 30000 });
  assert.strictEqual(res.status, 0, `stdout=${res.stdout} stderr=${res.stderr}`);
});
