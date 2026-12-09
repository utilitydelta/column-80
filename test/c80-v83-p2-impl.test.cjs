"use strict";

// White-box unit tests for session-v83 Phase 2 (`c80 pack`):
//   1. Frontier defaults & constants (`packCore.ts`)
//   2. `callersWithExtractor({ skipCallers: true })` zero call-hierarchy guarantee
//   3. `packWithExtractor` zero-work spies (`--no-shapes`, `--no-reach`, `--no-callers`)
//   4. `minePackTypeCandidates` across TS, Rust, Go (`pkg.Type`, aliases, shadowing, calls), Python
//   5. Transitive `defs` deduplication, `Methods of` block preservation, Go cross-pkg same-bare-name
//   6. `--max-types` cap, `ambiguous`/`not-found` shape drops, and `--max-lines` mining from full span
//   7. Strict priority-ordered `--budget` trimming, zero mid-item cuts, `--budget 0` unlimited
//   8. Epistemic `provenZero: false` preservation & target refusals (`not-found`, `ambiguous`)
//   9. `formatPackText` rendering & `runPack` pre-daemon validation matrix
//
// Run: SKIP_LIVE=1 node --test test/c80-v83-p2-impl.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

const { mod, cleanup } = bundleCore(
  "c80-v83-p2-impl",
  [
    'export { contextBoundsFor } from "../src/core/budgetProfile";',
    'export { callersWithExtractor, isInsideWorkspace, isWorkspaceOwnedFile } from "../src/cli/callersCore";',
    'export { DEFAULT_SHAPE_BUDGET, shapeWithExtractor } from "../src/cli/shapeCore";',
    'export { resolveRustTypeByName } from "../src/cli/addressing";',
    'export { DEFAULT_PACK_BUDGET, DEFAULT_PACK_MAX_CALLERS, DEFAULT_PACK_MAX_LINES, DEFAULT_PACK_MAX_TYPES, discoverLocalGoPackageClauses, estimatePackTokens, minePackTypeCandidates, packWithExtractor } from "../src/cli/packCore";',
    'export { formatPackText, runPack } from "../src/cli/commands/pack";',
  ].join("\n") + "\n",
);

const tmpDirs = [];

function mkTmpWorkspace(files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c83-p2-unit-")));
  tmpDirs.push(dir);
  const paths = {};
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
    paths[rel] = fs.realpathSync(full);
  }
  return { dir, paths };
}

function mkRange(startLine, startChar, endLine, endChar) {
  return {
    start: { line: startLine, character: startChar },
    end: { line: endLine, character: endChar },
  };
}

function sym(name, kind, startLine, endLine, opts = {}) {
  const defLine = opts.defLine ?? startLine;
  const selChar = opts.selChar ?? 0;
  return {
    name,
    kind,
    range: mkRange(startLine, opts.startChar ?? 0, endLine, opts.endChar ?? 1),
    selectionRange: mkRange(defLine, selChar, defLine, selChar + name.length),
    children: opts.children ?? [],
  };
}

test.after(() => {
  cleanup();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ===========================================================================
// 1. Defaults & Constants
// ===========================================================================

test("pack defaults match frontier bounds and frozen CLI contract", () => {
  const frontier = mod.contextBoundsFor("frontier");
  assert.strictEqual(mod.DEFAULT_PACK_BUDGET, 12000);
  assert.strictEqual(mod.DEFAULT_PACK_MAX_TYPES, frontier.rootCap);
  assert.strictEqual(mod.DEFAULT_PACK_MAX_TYPES, 16);
  assert.strictEqual(mod.DEFAULT_PACK_MAX_LINES, 0);
  assert.strictEqual(mod.DEFAULT_PACK_MAX_CALLERS, 50);
  assert.strictEqual(mod.estimatePackTokens(0), 0);
  assert.strictEqual(mod.estimatePackTokens(1), 1);
  assert.strictEqual(mod.estimatePackTokens(4), 1);
  assert.strictEqual(mod.estimatePackTokens(5), 2);
});

// ===========================================================================
// 2. callersWithExtractor({ skipCallers: true })
// ===========================================================================

test("callersWithExtractor with skipCallers: true sends zero call-hierarchy requests while keeping target resolution and reach", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "helper.ts": "export function helper(n: number): number {\n  return n + 1;\n}\n",
    "main.ts": [
      'import { helper } from "./helper";',
      "export function work(n: number): number {",
      "  return helper(n);",
      "}",
      "",
    ].join("\n"),
  });

  const calls = {
    supportsCallHierarchy: 0,
    prepareCallHierarchy: 0,
    incomingCalls: 0,
    definition: 0,
  };

  const fakeExtractor = {
    documentSymbols: async () => [
      sym("work", 12, 1, 3, { defLine: 1, selChar: 16 }),
    ],
    supportsCallHierarchy: () => {
      calls.supportsCallHierarchy += 1;
      throw new Error("must not call supportsCallHierarchy when skipCallers is true");
    },
    prepareCallHierarchy: async () => {
      calls.prepareCallHierarchy += 1;
      throw new Error("must not call prepareCallHierarchy when skipCallers is true");
    },
    incomingCalls: async () => {
      calls.incomingCalls += 1;
      throw new Error("must not call incomingCalls when skipCallers is true");
    },
    definition: async () => {
      calls.definition += 1;
      return {
        uri: pathToFileURL(paths["helper.ts"]).href,
        range: { startLine: 0, startCharacter: 16, endLine: 0, endCharacter: 22 },
      };
    },
  };

  const out = await mod.callersWithExtractor(fakeExtractor, {
    file: paths["main.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "work" },
    usages: false,
    reach: true,
    maxCallers: 50,
    skipCallers: true,
  });

  assert.strictEqual(out.status, "ok");
  assert.strictEqual(calls.supportsCallHierarchy, 0);
  assert.strictEqual(calls.prepareCallHierarchy, 0);
  assert.strictEqual(calls.incomingCalls, 0);
  assert.ok(calls.definition >= 1, "reach should still invoke definition()");
  assert.strictEqual(out.result.symbol, "work");
  assert.strictEqual(out.result.unverifiedReason, undefined);
  assert.ok(Array.isArray(out.result.reach) && out.result.reach.some((r) => r.name === "helper"));

  // Missing symbol still refuses cleanly even with skipCallers: true.
  const missing = await mod.callersWithExtractor(fakeExtractor, {
    file: paths["main.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "nope" },
    usages: false,
    reach: true,
    maxCallers: 50,
    skipCallers: true,
  });
  assert.strictEqual(missing.status, "not-found");
  assert.strictEqual(calls.supportsCallHierarchy, 0);
});

// ===========================================================================
// 3. Zero-work omission spies on packWithExtractor (table-driven)
// ===========================================================================

test("packWithExtractor honors --no-shapes, --no-reach, --no-callers with strict zero-work guarantees", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "work.ts": [
      "/** Compute a receipt. */",
      "export function compute(req: OrderReq): OrderRes {",
      "  return format(req);",
      "}",
      "",
    ].join("\n"),
    "helper.ts": "export function format(req: OrderReq): OrderRes { return {} as OrderRes; }\n",
    "caller.ts": "export function run(req: OrderReq) {\n  return compute(req);\n}\n",
  });

  const rows = [
    {
      label: "default (all enabled)",
      flags: { noShapes: false, noReach: false, noCallers: false, usages: false },
      expectShapeCalls: 2,
      expectCallersCalls: 1,
      expectCallersReach: true,
      expectCallersSkip: false,
      expectShapes: true,
      expectReach: true,
      expectCallers: true,
    },
    {
      label: "--no-shapes",
      flags: { noShapes: true, noReach: false, noCallers: false, usages: false },
      expectShapeCalls: 0,
      expectCallersCalls: 1,
      expectCallersReach: true,
      expectCallersSkip: false,
      expectShapes: false,
      expectReach: true,
      expectCallers: true,
    },
    {
      label: "--no-reach",
      flags: { noShapes: false, noReach: true, noCallers: false, usages: false },
      expectShapeCalls: 2,
      expectCallersCalls: 1,
      expectCallersReach: false,
      expectCallersSkip: false,
      expectShapes: true,
      expectReach: false,
      expectCallers: true,
    },
    {
      label: "--no-callers",
      flags: { noShapes: false, noReach: false, noCallers: true, usages: false },
      expectShapeCalls: 2,
      expectCallersCalls: 1,
      expectCallersReach: true,
      expectCallersSkip: true,
      expectShapes: true,
      expectReach: true,
      expectCallers: false,
    },
    {
      label: "--no-reach --no-callers",
      flags: { noShapes: false, noReach: true, noCallers: true, usages: false },
      expectShapeCalls: 2,
      expectCallersCalls: 0,
      expectShapes: true,
      expectReach: false,
      expectCallers: false,
    },
    {
      label: "--no-shapes --no-reach --no-callers",
      flags: { noShapes: true, noReach: true, noCallers: true, usages: false },
      expectShapeCalls: 0,
      expectCallersCalls: 0,
      expectShapes: false,
      expectReach: false,
      expectCallers: false,
    },
  ];

  for (const row of rows) {
    const shapeCalls = [];
    const callersCalls = [];
    const handle = {
      documentSymbols: async () => [
        sym("compute", 12, 1, 3, { defLine: 1, selChar: 16 }),
      ],
      shape: async (p) => {
        shapeCalls.push(p);
        const def = `interface ${p.typeName} {\n  id: string;\n}`;
        return {
          status: "ok",
          shape: {
            typeName: p.typeName,
            languageId: "typescript",
            definedIn: paths["work.ts"],
            definedLine: 1,
            defs: [{ name: p.typeName, def }],
            block: def,
            dropped: [],
            droppedBy: [],
          },
        };
      },
      callers: async (p) => {
        callersCalls.push(p);
        return {
          status: "ok",
          result: {
            symbol: "compute",
            file: paths["work.ts"],
            line: 2,
            languageId: "typescript",
            callers: p.skipCallers
              ? []
              : [
                  {
                    name: "run",
                    file: paths["caller.ts"],
                    line: 2,
                    column: 10,
                    callerDefLine: 1,
                    inWorkspace: true,
                    snippet: "return compute(req);",
                  },
                ],
            blastCount: p.skipCallers ? 0 : 1,
            provenZero: false,
            truncated: false,
            ...(p.reach
              ? {
                  reach: [
                    {
                      name: "format",
                      file: paths["helper.ts"],
                      line: 1,
                      signature: "export function format(req: OrderReq): OrderRes",
                    },
                  ],
                }
              : {}),
          },
        };
      },
    };

    const out = await mod.packWithExtractor(handle, {
      file: paths["work.ts"],
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "compute" },
      budget: 12000,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      ...row.flags,
    });

    assert.strictEqual(out.status, "ok", `[${row.label}] expected ok`);
    assert.strictEqual(shapeCalls.length, row.expectShapeCalls, `[${row.label}] shape call count`);
    assert.strictEqual(callersCalls.length, row.expectCallersCalls, `[${row.label}] callers call count`);
    if (row.expectCallersCalls > 0) {
      assert.strictEqual(callersCalls[0].reach, row.expectCallersReach, `[${row.label}] callers.reach param`);
      assert.strictEqual(callersCalls[0].skipCallers, row.expectCallersSkip, `[${row.label}] callers.skipCallers param`);
    }
    assert.strictEqual(out.result.shapes !== undefined, row.expectShapes, `[${row.label}] result.shapes presence`);
    assert.strictEqual(out.result.reach !== undefined, row.expectReach, `[${row.label}] result.reach presence`);
    assert.strictEqual(out.result.callers !== undefined, row.expectCallers, `[${row.label}] result.callers presence`);
  }
});

// ===========================================================================
// 4. Deterministic type mining (`minePackTypeCandidates`)
// ===========================================================================

test("minePackTypeCandidates extracts Go pkg.Type, aliases, respects shadowing/calls, and preserves bare receiver excludeName", () => {
  // Go cross-package qualified + same-package + shadowed + call-shaped exclusion.
  const goFullText = [
    "package table",
    "",
    "import (",
    '\t"example.com/app/options"',
    '\taliaspkg "example.com/app/aliased"',
    '\t"example.com/app/shadowed"',
    ")",
    "",
    "// Open creates a Table using options.Options and aliaspkg.Policy.",
    "func Open(opts options.Options, pol aliaspkg.Policy) *Table {",
    "\tshadowed := 42",
    "\t_ = shadowed.IgnoredField",
    "\t_ = options.NewHelper(opts)",
    "\treturn &Table{}",
    "}",
    "",
  ].join("\n");

  const goCandidates = mod.minePackTypeCandidates({
    languageId: "go",
    symbol: "(*Table).Open",
    signature: "func Open(opts options.Options, pol aliaspkg.Policy) *Table",
    docComment: "// Open creates a Table using options.Options and aliaspkg.Policy.",
    code: [
      "func Open(opts options.Options, pol aliaspkg.Policy) *Table {",
      "\tshadowed := 42",
      "\t_ = shadowed.IgnoredField",
      "\t_ = options.NewHelper(opts)",
      "\treturn &Table{}",
      "}",
    ].join("\n"),
    fullText: goFullText,
  });

  assert.ok(goCandidates.includes("options.Options"), `expected options.Options in ${JSON.stringify(goCandidates)}`);
  assert.ok(
    !goCandidates.includes("Options"),
    `must not double-query bare Options alongside options.Options: ${JSON.stringify(goCandidates)}`,
  );
  assert.ok(
    goCandidates.includes("example.com/app/aliased.Policy"),
    `aliased import must map to importPath.Type: ${JSON.stringify(goCandidates)}`,
  );
  assert.ok(goCandidates.includes("Table"), `same-package Table must stay bare: ${JSON.stringify(goCandidates)}`);
  assert.ok(
    !goCandidates.some((c) => c.includes("NewHelper")),
    `call options.NewHelper(...) must not be mined as a type: ${JSON.stringify(goCandidates)}`,
  );
  assert.ok(
    !goCandidates.some((c) => c.includes("IgnoredField")),
    `shadowed local qualifier must not be mined: ${JSON.stringify(goCandidates)}`,
  );

  // Rust receiver Store must NOT be excluded when symbol is `Store::process`.
  const rustCandidates = mod.minePackTypeCandidates({
    languageId: "rust",
    symbol: "Store::process",
    signature: "pub fn process(&self, other: &Store, item: &BatchItem) -> ProcessReport",
    docComment: "/// Uses `Store` and `process`.",
    code: "pub fn process(&self, other: &Store, item: &BatchItem) -> ProcessReport { todo!() }",
    fullText: "",
  });
  assert.deepStrictEqual(rustCandidates, ["Store", "BatchItem", "ProcessReport"]);

  // Python docstring prose does not leak non-backticked capitalized words, while backticked types survive.
  const pyCandidates = mod.minePackTypeCandidates({
    languageId: "python",
    symbol: "Order.total",
    signature: "def total(self, extra: LineItem) -> int:",
    docComment: '"""Compute total using `Order` and `AuditNote`."""',
    code: "def total(self, extra: LineItem) -> int:\n    return 0",
    fullText: "",
  });
  assert.ok(pyCandidates.includes("LineItem"));
  assert.ok(pyCandidates.includes("Order"), "bare excludeName `total` must not exclude receiver `Order`");
  assert.ok(pyCandidates.includes("AuditNote"));
  assert.ok(!pyCandidates.includes("Compute"), "plain prose word in Python docstring must not be mined");
});

// ===========================================================================
// 5. Transitive `defs` deduplication, `Methods of` preservation, Go cross-pkg
// ===========================================================================

test("packWithExtractor deduplicates transitive defs across shapes, preserves Methods header, and skips already-emitted candidates", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "proc.ts": [
      "export function run(a: OrderInput, b: OrderReceipt, c: SharedInfo): void {",
      "  void a; void b; void c;",
      "}",
      "",
    ].join("\n"),
  });

  const sharedDef = "interface SharedInfo {\n  sharedAuditCode: string;\n}";
  const inputDef = "interface OrderInput {\n  meta: SharedInfo;\n}";
  const receiptDef = "interface OrderReceipt {\n  meta: SharedInfo;\n}";
  const receiptMethods = "Methods of `OrderReceipt`:\n  summary(): string";

  const queried = [];
  const handle = {
    documentSymbols: async () => [sym("run", 12, 0, 2, { defLine: 0, selChar: 16 })],
    shape: async (p) => {
      queried.push(p.typeName);
      if (p.typeName === "OrderInput") {
        return {
          status: "ok",
          shape: {
            typeName: "OrderInput",
            languageId: "typescript",
            definedIn: paths["proc.ts"],
            definedLine: 1,
            defs: [
              { name: "OrderInput", def: inputDef },
              { name: "SharedInfo", def: sharedDef },
            ],
            block: `${inputDef}\n\n${sharedDef}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "OrderReceipt") {
        return {
          status: "ok",
          shape: {
            typeName: "OrderReceipt",
            languageId: "typescript",
            definedIn: paths["proc.ts"],
            definedLine: 1,
            defs: [
              { name: "OrderReceipt", def: receiptDef },
              { name: "SharedInfo", def: sharedDef },
            ],
            block: `${receiptMethods}\n\n${receiptDef}\n\n${sharedDef}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "SharedInfo") {
        return {
          status: "ok",
          shape: {
            typeName: "SharedInfo",
            languageId: "typescript",
            definedIn: paths["proc.ts"],
            definedLine: 1,
            defs: [{ name: "SharedInfo", def: sharedDef }],
            block: sharedDef,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      throw new Error(`unexpected shape query for ${p.typeName}`);
    },
  };

  const out = await mod.packWithExtractor(handle, {
    file: paths["proc.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "run" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: true,
    noCallers: true,
    usages: false,
  });

  assert.strictEqual(out.status, "ok");
  // SharedInfo is resolved (so a distinct local type sharing a transitive name
  // can never be masked) and then deduplicated because its identical def was
  // already emitted transitively by OrderInput.
  assert.deepStrictEqual(queried, ["OrderInput", "OrderReceipt", "SharedInfo"]);
  assert.strictEqual(out.result.shapes.length, 2);

  const allDefs = out.result.shapes.flatMap((s) => s.defs);
  assert.deepStrictEqual(
    allDefs.map((d) => d.name),
    ["OrderInput", "SharedInfo", "OrderReceipt"],
  );
  const receiptShape = out.result.shapes[1];
  assert.ok(receiptShape.block.includes("Methods of `OrderReceipt`:"), "must preserve leading Methods header");
  assert.ok(receiptShape.block.includes("interface OrderReceipt"), "must keep OrderReceipt def");
  assert.ok(!receiptShape.block.includes("sharedAuditCode"), "must strip duplicate SharedInfo from block");
});

test("packWithExtractor keeps distinct Go qualified types sharing a bare name across two packages", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "use.go": [
      "package main",
      "",
      "import (",
      '\t"example.com/mod/alpha"',
      '\t"example.com/mod/beta"',
      ")",
      "",
      "func Merge(a alpha.Config, b beta.Config) int {",
      "\treturn 0",
      "}",
      "",
    ].join("\n"),
  });

  const queried = [];
  const handle = {
    documentSymbols: async () => [sym("Merge", 12, 7, 9, { defLine: 7, selChar: 5 })],
    shape: async (p) => {
      queried.push(p.typeName);
      const def =
        p.typeName === "alpha.Config"
          ? "type Config struct {\n\tAlphaVal int\n}"
          : "type Config struct {\n\tBetaVal string\n}";
      return {
        status: "ok",
        shape: {
          typeName: p.typeName,
          languageId: "go",
          definedIn: paths["use.go"],
          definedLine: 1,
          defs: [{ name: "Config", def }],
          block: def,
          dropped: [],
          droppedBy: [],
        },
      };
    },
  };

  const out = await mod.packWithExtractor(handle, {
    file: paths["use.go"],
    languageId: "go",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "Merge" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: true,
    noCallers: true,
    usages: false,
  });

  assert.strictEqual(out.status, "ok");
  assert.deepStrictEqual(queried, ["alpha.Config", "beta.Config"]);
  assert.strictEqual(out.result.shapes.length, 2);
  assert.ok(out.result.shapes[0].block.includes("AlphaVal"));
  assert.ok(out.result.shapes[1].block.includes("BetaVal"));
});

// ===========================================================================
// 6. --max-types, ambiguous/not-found drops, and --max-lines full-span mining
// ===========================================================================

test("packWithExtractor records max-types, ambiguous, not-found drops and mines full body even under --max-lines", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "fn.ts": [
      "/** Doc line. */",
      "export function pipe(a: FirstType, b: AmbigType, c: MissingType, d: OverflowType): void {",
      "  const x = 1;",
      "  const y = 2;",
      "  const z = 3;",
      "  const late: LateBodyType = {} as LateBodyType;",
      "  void a; void b; void c; void d; void x; void y; void z; void late;",
      "}",
      "",
    ].join("\n"),
  });

  const queried = [];
  const handle = {
    documentSymbols: async () => [sym("pipe", 12, 1, 7, { defLine: 1, selChar: 16 })],
    shape: async (p) => {
      queried.push(p.typeName);
      if (p.typeName === "AmbigType") {
        return { status: "ambiguous", candidates: [{ file: paths["fn.ts"], line: 1, character: 0 }] };
      }
      if (p.typeName === "MissingType") {
        return { status: "not-found" };
      }
      const def = `interface ${p.typeName} {\n  v: number;\n}`;
      return {
        status: "ok",
        shape: {
          typeName: p.typeName,
          languageId: "typescript",
          definedIn: paths["fn.ts"],
          definedLine: 1,
          defs: [{ name: p.typeName, def }],
          block: def,
          dropped: [],
          droppedBy: [],
        },
      };
    },
  };

  // --max-types 3 caps resolution to FirstType, AmbigType, MissingType; OverflowType & LateBodyType drop as max-types.
  const capped = await mod.packWithExtractor(handle, {
    file: paths["fn.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "pipe" },
    budget: 12000,
    maxTypes: 3,
    maxLines: 3,
    maxCallers: 50,
    noShapes: false,
    noReach: true,
    noCallers: true,
    usages: false,
  });

  assert.strictEqual(capped.status, "ok");
  assert.strictEqual(capped.result.body.truncated, true);
  assert.strictEqual(capped.result.body.endLine - capped.result.body.startLine + 1, 3);
  assert.strictEqual(capped.result.body.totalSymbolLines, 8);
  assert.deepStrictEqual(queried, ["FirstType", "AmbigType", "MissingType"]);
  assert.strictEqual(capped.result.shapes.length, 1);
  assert.strictEqual(capped.result.budget.truncated, false);
  assert.deepStrictEqual(capped.result.budget.dropped, [
    { section: "shape", name: "AmbigType", cause: "ambiguous" },
    { section: "shape", name: "MissingType", cause: "not-found" },
    { section: "shape", name: "OverflowType", cause: "max-types" },
    { section: "shape", name: "LateBodyType", cause: "max-types" },
  ]);

  // --max-types 0 is unlimited and resolves LateBodyType from line 6 even with --max-lines 3!
  queried.length = 0;
  const unlimitedTypes = await mod.packWithExtractor(handle, {
    file: paths["fn.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "pipe" },
    budget: 12000,
    maxTypes: 0,
    maxLines: 3,
    maxCallers: 50,
    noShapes: false,
    noReach: true,
    noCallers: true,
    usages: false,
  });
  assert.strictEqual(unlimitedTypes.status, "ok");
  assert.ok(unlimitedTypes.result.shapes.some((s) => s.typeName === "LateBodyType"));
});

// ===========================================================================
// 7. Priority-ordered --budget trimming, zero mid-item cuts, --budget 0
// ===========================================================================

test("packWithExtractor trims strictly in priority order without mid-item cuts, and honors --budget 0 unlimited", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "work.ts": [
      "export function run(a: BigType, b: FitType): void {",
      "  void a; void b;",
      "}",
      "",
    ].join("\n"),
    "callees.ts": "export function helperOne(): void {}\nexport function helperTwo(): void {}\n",
    "callers.ts": "export function c1() { run(); }\nexport function c2() { run(); }\n",
  });

  const bigDef = `interface BigType {\n  ${"a".repeat(380)}: string;\n}`; // ~100 tokens
  const fitDef = "interface FitType {\n  ok: boolean;\n}"; // ~10 tokens
  const seenPerTypeBudgets = [];

  const makeHandle = (simulateFieldCut = false) => ({
    documentSymbols: async () => [sym("run", 12, 0, 2, { defLine: 0, selChar: 16 })],
    shape: async (p) => {
      seenPerTypeBudgets.push({ typeName: p.typeName, budget: p.budget });
      if (p.typeName === "BigType") {
        if (simulateFieldCut && p.budget < mod.DEFAULT_SHAPE_BUDGET) {
          // Simulate walkDataShape cutting fields mid-struct when perTypeBudget is tight.
          const cutDef = "interface BigType {\n  ... 1 more fields\n}";
          return {
            status: "ok",
            shape: {
              typeName: "BigType",
              languageId: "typescript",
              definedIn: paths["work.ts"],
              definedLine: 1,
              defs: [{ name: "BigType", def: cutDef }],
              block: cutDef,
              dropped: [],
              droppedBy: [],
            },
          };
        }
        return {
          status: "ok",
          shape: {
            typeName: "BigType",
            languageId: "typescript",
            definedIn: paths["work.ts"],
            definedLine: 1,
            defs: [{ name: "BigType", def: bigDef }],
            block: bigDef,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      return {
        status: "ok",
        shape: {
          typeName: "FitType",
          languageId: "typescript",
          definedIn: paths["work.ts"],
          definedLine: 1,
          defs: [{ name: "FitType", def: fitDef }],
          block: fitDef,
          dropped: [],
          droppedBy: [],
        },
      };
    },
    callers: async (p) => ({
      status: "ok",
      result: {
        symbol: "run",
        file: paths["work.ts"],
        line: 1,
        languageId: "typescript",
        callers: [
          {
            name: "c1",
            file: paths["callers.ts"],
            line: 1,
            column: 24,
            callerDefLine: 1,
            inWorkspace: true,
            snippet: "export function c1() { run(); }",
          },
          {
            name: "c2",
            file: paths["callers.ts"],
            line: 2,
            column: 24,
            callerDefLine: 2,
            inWorkspace: true,
            snippet: "export function c2() { run(); }",
          },
        ],
        blastCount: 2,
        provenZero: false,
        truncated: false,
        reach: [
          {
            name: "helperOne",
            file: paths["callees.ts"],
            line: 1,
            signature: "export function helperOne(): void",
          },
          {
            name: "helperTwo",
            file: paths["callees.ts"],
            line: 2,
            signature: "export function helperTwo(): void",
          },
        ],
        ...(p.usages
          ? {
              usages: [
                {
                  file: paths["callers.ts"],
                  startLine: 1,
                  endLine: 2,
                  text: "export function c1() { run(); }\nexport function c2() { run(); }",
                },
              ],
            }
          : {}),
      },
    }),
  });

  // Body is ~18 tokens; FitType is ~10 tokens; helperOne is ~17 tokens; c1 is ~14 tokens.
  // With budget=50: body(18) + FitType(10) = 28, helperOne(17) -> 45, helperTwo(17) drops,
  // c1(14) drops -> callers.truncated=true, usages drops -> usages drop recorded.
  const tight = await mod.packWithExtractor(makeHandle(true), {
    file: paths["work.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "run" },
    budget: 50,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: false,
    noCallers: false,
    usages: true,
  });

  assert.strictEqual(tight.status, "ok");
  assert.strictEqual(tight.result.budget.limitTokens, 50);
  assert.strictEqual(tight.result.budget.truncated, true);
  assert.ok(tight.result.budget.usedTokens <= 50, `usedTokens ${tight.result.budget.usedTokens} must stay <= 50`);
  // Every handle.shape call receives frontier DEFAULT_SHAPE_BUDGET so methods/consts are never clipped mid-item.
  assert.ok(
    seenPerTypeBudgets.length >= 2 && seenPerTypeBudgets.every((b) => b.budget === mod.DEFAULT_SHAPE_BUDGET),
    `expected frontier DEFAULT_SHAPE_BUDGET on every shape call, got ${JSON.stringify(seenPerTypeBudgets)}`,
  );
  // BigType (~100 tok) was rejected whole; FitType survived intact.
  assert.deepStrictEqual(
    tight.result.shapes.map((s) => s.typeName),
    ["FitType"],
  );
  assert.strictEqual(tight.result.shapes[0].defs[0].def, fitDef);
  assert.deepStrictEqual(
    tight.result.reach.map((r) => r.name),
    ["helperOne"],
  );
  assert.strictEqual(tight.result.callers.blastCount, 2, "must preserve honest blastCount");
  assert.strictEqual(tight.result.callers.provenZero, false);
  assert.strictEqual(tight.result.callers.truncated, true);
  assert.strictEqual(tight.result.callers.entries.length, 0);
  assert.deepStrictEqual(tight.result.callers.usages, []);
  assert.deepStrictEqual(tight.result.budget.dropped, [
    { section: "shape", name: "BigType", cause: "budget" },
    { section: "reach", name: "helperTwo", cause: "budget" },
    { section: "callers", cause: "budget" },
    { section: "usages", cause: "budget" },
  ]);

  // --budget 0 is unlimited: limitTokens: null, truncated: false, everything included.
  const unlimited = await mod.packWithExtractor(makeHandle(false), {
    file: paths["work.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "run" },
    budget: 0,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: false,
    noCallers: false,
    usages: true,
  });

  assert.strictEqual(unlimited.status, "ok");
  assert.strictEqual(unlimited.result.budget.limitTokens, null);
  assert.strictEqual(unlimited.result.budget.truncated, false);
  assert.deepStrictEqual(unlimited.result.budget.dropped, []);
  assert.strictEqual(unlimited.result.shapes.length, 2);
  assert.strictEqual(unlimited.result.reach.length, 2);
  assert.strictEqual(unlimited.result.callers.entries.length, 2);
  assert.strictEqual(unlimited.result.callers.usages.length, 1);

  // Body exceeding tight budget alone still keeps body whole and makes 0 shape calls.
  const zeroShapeCalls = [];
  const tinyBudget = await mod.packWithExtractor(
    {
      documentSymbols: async () => [sym("run", 12, 0, 2, { defLine: 0, selChar: 16 })],
      shape: async (p) => {
        zeroShapeCalls.push(p);
        return { status: "not-found" };
      },
    },
    {
      file: paths["work.ts"],
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "run" },
      budget: 5,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      noShapes: false,
      noReach: true,
      noCallers: true,
      usages: false,
    },
  );
  assert.strictEqual(tinyBudget.status, "ok");
  assert.strictEqual(zeroShapeCalls.length, 0, "must not call handle.shape when remaining pack budget is already 0");
  assert.strictEqual(tinyBudget.result.body.truncated, false);
  assert.strictEqual(tinyBudget.result.budget.truncated, true);
  assert.deepStrictEqual(tinyBudget.result.budget.dropped, [
    { section: "shape", name: "BigType", cause: "budget" },
    { section: "shape", name: "FitType", cause: "budget" },
  ]);
});

// ===========================================================================
// 8. Epistemic provenZero honesty & target refusals
// ===========================================================================

test("packWithExtractor preserves provenZero: false / unverifiedReason, --max-callers truncation, and target refusals", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "mod.ts": [
      "export class A { run(): number { return 1; } }",
      "export class B { run(): number { return 2; } }",
      "export function solo(): number { return 3; }",
      "",
    ].join("\n"),
  });

  const handle = {
    documentSymbols: async () => [
      sym("A", 5, 0, 0, {
        defLine: 0,
        selChar: 13,
        children: [sym("run", 6, 0, 0, { defLine: 0, selChar: 17 })],
      }),
      sym("B", 5, 1, 1, {
        defLine: 1,
        selChar: 13,
        children: [sym("run", 6, 1, 1, { defLine: 1, selChar: 17 })],
      }),
      sym("solo", 12, 2, 2, { defLine: 2, selChar: 16 }),
    ],
    callers: async () => ({
      status: "ok",
      result: {
        symbol: "solo",
        file: paths["mod.ts"],
        line: 3,
        languageId: "typescript",
        callers: [],
        blastCount: 0,
        provenZero: false,
        unverifiedReason: "injected incomingCalls failure",
        truncated: false,
      },
    }),
  };

  // Unverified callers preserved cleanly and formatted without claiming provenZero.
  const unverified = await mod.packWithExtractor(handle, {
    file: paths["mod.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "solo" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: true,
    noReach: true,
    noCallers: false,
    usages: false,
  });
  assert.strictEqual(unverified.status, "ok");
  assert.strictEqual(unverified.result.callers.provenZero, false);
  assert.strictEqual(unverified.result.callers.unverifiedReason, "injected incomingCalls failure");
  const text = mod.formatPackText(unverified.result, dir);
  assert.ok(!text.includes("provenZero"));
  assert.match(text, /unverified:\s*injected incomingCalls failure/);

  // Ambiguous target refuses cleanly.
  const ambig = await mod.packWithExtractor(handle, {
    file: paths["mod.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "run" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: true,
    noReach: true,
    noCallers: true,
    usages: false,
  });
  assert.strictEqual(ambig.status, "ambiguous");
  assert.strictEqual(ambig.candidates.length, 2);

  // Missing file refuses with not-found.
  const missingFile = await mod.packWithExtractor(handle, {
    file: path.join(dir, "nope.ts"),
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "solo" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: true,
    noReach: true,
    noCallers: true,
    usages: false,
  });
  assert.strictEqual(missingFile.status, "not-found");
});

// ===========================================================================
// 9. formatPackText & runPack pre-daemon validation matrix
// ===========================================================================

test("formatPackText renders ordered sections and budget footers cleanly", () => {
  const { dir, paths } = mkTmpWorkspace({
    "a.ts": "export function foo(): void {}\n",
  });
  const baseResult = {
    symbol: "foo",
    file: paths["a.ts"],
    languageId: "typescript",
    body: {
      symbol: "foo",
      kind: "function",
      file: paths["a.ts"],
      languageId: "typescript",
      startLine: 1,
      endLine: 1,
      defLine: 1,
      totalSymbolLines: 1,
      truncated: false,
      body: "export function foo(): void {}",
    },
    shapes: [],
    reach: [],
    callers: {
      blastCount: 0,
      provenZero: true,
      truncated: false,
      entries: [],
      usages: [],
    },
    budget: {
      limitTokens: null,
      usedTokens: 8,
      truncated: false,
      dropped: [{ section: "shape", name: "Ghost", cause: "not-found" }],
    },
  };

  const txt = mod.formatPackText(baseResult, dir);
  assert.ok(txt.includes("=== body ==="));
  assert.ok(txt.includes("=== shapes ==="));
  assert.ok(txt.includes("=== reach ==="));
  assert.ok(txt.includes("=== callers ==="));
  assert.ok(txt.includes("=== usages ==="));
  assert.ok(txt.includes("0 callers (provenZero)"));
  assert.ok(txt.includes("budget: 8 tokens (unlimited) (dropped: shape:Ghost(not-found))"));
});

test("runPack pre-daemon validation refuses invalid options, missing files, and unsupported languages with exit 2", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "ok.ts": "export function f(): void {}\n",
    "readme.md": "# docs\n",
  });

  const base = {
    target: `${paths["ok.ts"]}::f`,
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: false,
    noCallers: false,
    usages: false,
    root: dir,
    waitReadyMs: 1000,
    noWait: true,
  };

  const rows = [
    { label: "--usages + --no-callers", override: { usages: true, noCallers: true }, code: "usage" },
    { label: "negative budget", override: { budget: -1 }, code: "usage" },
    { label: "negative maxTypes", override: { maxTypes: -1 }, code: "usage" },
    { label: "negative maxLines", override: { maxLines: -1 }, code: "usage" },
    { label: "zero maxCallers", override: { maxCallers: 0 }, code: "usage" },
    { label: "invalid target", override: { target: paths["ok.ts"] }, code: "usage" },
    { label: "missing file", override: { target: `${path.join(dir, "absent.ts")}::f` }, code: "not-found" },
    { label: "unsupported ext", override: { target: `${paths["readme.md"]}::f` }, code: "unsupported-language" },
  ];

  for (const row of rows) {
    const out = await mod.runPack({ ...base, ...row.override });
    assert.strictEqual(out.exitCode, 2, `[${row.label}] expected exit 2`);
    assert.strictEqual(out.envelope.ok, false, `[${row.label}] expected ok: false`);
    assert.strictEqual(out.envelope.command, "pack", `[${row.label}] expected command pack`);
    assert.strictEqual(out.envelope.error.code, row.code, `[${row.label}] expected error.code ${row.code}`);
  }
});

// ===========================================================================
// 10. Read-only withRead discipline, Go cross-pkg dedup/retry, signature edge
//     cases, shape error resilience, and callers->usages priority cutoff
// ===========================================================================

test("shapeWithExtractor and resolveRustTypeByName never mutate overlays via ensureOpen and tolerate non-file URIs", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "types.ts": "export interface Box { val: number; }\n",
    "a.rs": "pub struct Dup { pub x: i32 }\n",
    "b.rs": "pub use crate::a::Dup;\n",
  });

  let ensureOpenCalls = 0;
  const tsCursor = { uri: pathToFileURL(paths["types.ts"]).href, line: 0, character: 17 };
  const shapeOut = await mod.shapeWithExtractor(
    {
      ensureOpen: () => {
        ensureOpenCalls += 1;
        throw new Error("ensureOpen must never be invoked inside read-only shapeWithExtractor");
      },
      completeMembers: async () => [],
      hoverSurface: async () => ({ signature: "interface Box" }),
      example: async () => undefined,
      definition: async (c) => ({
        uri: c.uri,
        range: { startLine: c.line, startCharacter: c.character, endLine: c.line, endCharacter: c.character + 3 },
      }),
      qualifyImport: async () => undefined,
      membersOfType: async () => [{ name: "val", kind: "field", signature: "val: number" }],
    },
    "typescript",
    { typeName: "Box", budget: 4000, projectRoot: dir },
    async () => ({ status: "ok", cursor: tsCursor }),
  );
  assert.strictEqual(shapeOut.status, "ok");
  assert.strictEqual(ensureOpenCalls, 0);

  // Non-file virtual URI degrades without throwing ERR_INVALID_URL_SCHEME.
  const virtualCursor = { uri: "untitled:virtual.ts", line: 0, character: 0 };
  const virtualOut = await mod.shapeWithExtractor(
    {
      completeMembers: async () => [],
      hoverSurface: async () => undefined,
      example: async () => undefined,
      definition: async () => undefined,
      qualifyImport: async () => undefined,
      membersOfType: async () => [],
    },
    "typescript",
    { typeName: "Ghost", budget: 4000, projectRoot: dir },
    async () => ({ status: "ok", cursor: virtualCursor }),
  );
  assert.strictEqual(virtualOut.status, "ok");
  assert.strictEqual(virtualOut.shape.definedIn, "untitled:virtual.ts");

  // resolveRustTypeByName collapses pub use re-exports without calling ensureOpen.
  const rsA = pathToFileURL(paths["a.rs"]).href;
  const rsB = pathToFileURL(paths["b.rs"]).href;
  const rsOut = await mod.resolveRustTypeByName(
    {
      ensureOpen: () => {
        ensureOpenCalls += 1;
        throw new Error("ensureOpen must never be called inside resolveRustTypeByName");
      },
      workspaceSymbols: async () => [
        {
          name: "Dup",
          kind: 23,
          location: { uri: rsA, range: { start: { line: 0, character: 11 }, end: { line: 0, character: 14 } } },
        },
        {
          name: "Dup",
          kind: 23,
          location: { uri: rsB, range: { start: { line: 0, character: 18 }, end: { line: 0, character: 21 } } },
        },
      ],
      definition: async () => ({
        uri: rsA,
        range: { startLine: 0, startCharacter: 11, endLine: 0, endCharacter: 14 },
      }),
    },
    "Dup",
  );
  assert.strictEqual(rsOut.status, "ok");
  assert.strictEqual(rsOut.cursor.uri, rsA);
  assert.strictEqual(ensureOpenCalls, 0);
});

test("packWithExtractor preserves local+qualified Go types, distinct transitive defs, and retries ambiguous unaliased Go imports", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "main.go": [
      "package main",
      "",
      "import (",
      '\t"example.com/mod/alpha"',
      '\t"example.com/mod/beta"',
      '\t"example.com/mod/v1/cfg"',
      ")",
      "",
      "type Config struct {",
      "\tLocalFlag bool",
      "}",
      "",
      "func Work(a alpha.Config, b beta.Config, c Config, s cfg.Settings) int {",
      "\treturn 0",
      "}",
      "",
    ].join("\n"),
  });

  const queried = [];
  const handle = {
    documentSymbols: async () => [sym("Work", 12, 12, 14, { defLine: 12, selChar: 5 })],
    shape: async (p) => {
      queried.push(p.typeName);
      if (p.typeName === "alpha.Config") {
        const d1 = "type Config struct {\n\tAlphaVal int\n\tMeta Meta\n}";
        const m1 = "type Meta struct {\n\tAlphaTag string\n}";
        return {
          status: "ok",
          shape: {
            typeName: p.typeName,
            languageId: "go",
            definedIn: paths["main.go"],
            definedLine: 1,
            defs: [
              { name: "Config", def: d1 },
              { name: "Meta", def: m1 },
            ],
            block: `${d1}\n\n${m1}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "beta.Config") {
        const d2 = "type Config struct {\n\tBetaVal string\n\tMeta Meta\n}";
        const m2 = "type Meta struct {\n\tBetaScore int\n}";
        return {
          status: "ok",
          shape: {
            typeName: p.typeName,
            languageId: "go",
            definedIn: paths["main.go"],
            definedLine: 1,
            defs: [
              { name: "Config", def: d2 },
              { name: "Meta", def: m2 },
            ],
            block: `${d2}\n\n${m2}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "Config") {
        const localDef = "type Config struct {\n\tLocalFlag bool\n}";
        return {
          status: "ok",
          shape: {
            typeName: p.typeName,
            languageId: "go",
            definedIn: paths["main.go"],
            definedLine: 9,
            defs: [{ name: "Config", def: localDef }],
            block: localDef,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "cfg.Settings") {
        return {
          status: "ambiguous",
          candidates: [
            { file: "/v1/cfg/cfg.go", line: 3, character: 5 },
            { file: "/v2/cfg/cfg.go", line: 3, character: 5 },
          ],
        };
      }
      if (p.typeName === "example.com/mod/v1/cfg.Settings") {
        const sDef = "type Settings struct {\n\tV1Port int\n}";
        return {
          status: "ok",
          shape: {
            typeName: p.typeName,
            languageId: "go",
            definedIn: paths["main.go"],
            definedLine: 1,
            defs: [{ name: "Settings", def: sDef }],
            block: sDef,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      return { status: "not-found" };
    },
  };

  const out = await mod.packWithExtractor(handle, {
    file: paths["main.go"],
    languageId: "go",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "Work" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: true,
    noCallers: true,
    usages: false,
  });

  assert.strictEqual(out.status, "ok");
  assert.ok(queried.includes("example.com/mod/v1/cfg.Settings"), `expected full-path retry on ambiguity; got ${JSON.stringify(queried)}`);
  const blocks = out.result.shapes.map((s) => s.block).join("\n\n");
  assert.ok(blocks.includes("AlphaTag"), "expected alpha.Meta");
  assert.ok(blocks.includes("BetaScore"), "expected distinct beta.Meta to survive");
  assert.ok(blocks.includes("LocalFlag"), "expected local main.Config to survive");
  assert.ok(blocks.includes("V1Port"), "expected retried cfg.Settings to resolve");
  const cfgShape = out.result.shapes.find((s) => s.block.includes("V1Port"));
  assert.strictEqual(cfgShape.typeName, "cfg.Settings", "retried shape must preserve compact pkg.Type name");
});

test("packWithExtractor mines return types across TS typed/bare arrows, Python backslash sigs, and Go inline struct/interface returns", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "ts_arrows.ts": [
      "export const typedArrow: (req: InputReq) => OutputRes = (req) => ({ code: req.id.length });",
      "export const bareArrow: (req: BareIn) => BareOut = req => ({ code: req.id.length });",
      "",
    ].join("\n"),
    "py_back.py": [
      "def multiline(req: PyReq) \\",
      "    -> PyRes:",
      '    """Docstring."""',
      "    return PyRes()",
      "",
    ].join("\n"),
    "go_inline.go": [
      "package main",
      "func Make(x GoIn) struct{ Extra GoOut } {",
      "\treturn struct{ Extra GoOut }{}",
      "}",
      "func Reader(x IfaceIn) interface{ Get() IfaceOut } {",
      "\treturn nil",
      "}",
      "",
    ].join("\n"),
  });

  const makeEchoHandle = (symbols, languageId, filePath) => ({
    documentSymbols: async () => symbols,
    shape: async (p) => {
      const def = `type ${p.typeName} {}`;
      return {
        status: "ok",
        shape: {
          typeName: p.typeName,
          languageId,
          definedIn: filePath,
          definedLine: 1,
          defs: [{ name: p.typeName, def }],
          block: def,
          dropped: [],
          droppedBy: [],
        },
      };
    },
  });

  const rows = [
    {
      label: "TS parenthesized typed arrow",
      file: paths["ts_arrows.ts"],
      languageId: "typescript",
      symbols: [sym("typedArrow", 14, 0, 0, { defLine: 0, selChar: 13 })],
      symbolSpec: "typedArrow",
      wantTypes: ["InputReq", "OutputRes"],
    },
    {
      label: "TS bare-param typed arrow",
      file: paths["ts_arrows.ts"],
      languageId: "typescript",
      symbols: [sym("bareArrow", 14, 1, 1, { defLine: 1, selChar: 13 })],
      symbolSpec: "bareArrow",
      wantTypes: ["BareIn", "BareOut"],
    },
    {
      label: "Python backslash continuation",
      file: paths["py_back.py"],
      languageId: "python",
      symbols: [sym("multiline", 12, 0, 3, { defLine: 0, selChar: 4 })],
      symbolSpec: "multiline",
      wantTypes: ["PyReq", "PyRes"],
    },
    {
      label: "Go inline struct return",
      file: paths["go_inline.go"],
      languageId: "go",
      symbols: [sym("Make", 12, 1, 3, { defLine: 1, selChar: 5 })],
      symbolSpec: "Make",
      wantTypes: ["GoIn", "GoOut"],
    },
    {
      label: "Go inline interface return",
      file: paths["go_inline.go"],
      languageId: "go",
      symbols: [sym("Reader", 12, 4, 6, { defLine: 4, selChar: 5 })],
      symbolSpec: "Reader",
      wantTypes: ["IfaceIn", "IfaceOut"],
    },
  ];

  for (const row of rows) {
    const out = await mod.packWithExtractor(makeEchoHandle(row.symbols, row.languageId, row.file), {
      file: row.file,
      languageId: row.languageId,
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: row.symbolSpec },
      budget: 12000,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      noShapes: false,
      noReach: true,
      noCallers: true,
      usages: false,
    });
    assert.strictEqual(out.status, "ok", `[${row.label}] expected ok`);
    const names = out.result.shapes.map((s) => s.typeName);
    for (const want of row.wantTypes) {
      assert.ok(names.includes(want), `[${row.label}] expected ${want} in ${JSON.stringify(names)}`);
    }
  }
});

test("packWithExtractor isolates handle.shape rejections and enforces callers-over-usages priority cutoff without blocking --max-callers usages", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "work.ts": "export function run(a: GoodType, b: BoomType, c: AfterType): void { void a; void b; void c; }\n",
    "c.ts": "export function c1() {}\n",
  });

  // 1. Throwing candidate degrades to not-found; siblings survive.
  const resilient = await mod.packWithExtractor(
    {
      documentSymbols: async () => [sym("run", 12, 0, 0, { defLine: 0, selChar: 16 })],
      shape: async (p) => {
        if (p.typeName === "BoomType") {
          throw new Error("synthetic shape error");
        }
        const def = `interface ${p.typeName} { id: number; }`;
        return {
          status: "ok",
          shape: {
            typeName: p.typeName,
            languageId: "typescript",
            definedIn: paths["work.ts"],
            definedLine: 1,
            defs: [{ name: p.typeName, def }],
            block: def,
            dropped: [],
            droppedBy: [],
          },
        };
      },
    },
    {
      file: paths["work.ts"],
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "run" },
      budget: 12000,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      noShapes: false,
      noReach: true,
      noCallers: true,
      usages: false,
    },
  );
  assert.strictEqual(resilient.status, "ok");
  assert.deepStrictEqual(
    resilient.result.shapes.map((s) => s.typeName),
    ["GoodType", "AfterType"],
  );
  assert.deepStrictEqual(resilient.result.budget.dropped, [
    { section: "shape", name: "BoomType", cause: "not-found" },
  ]);

  // 2. When --max-callers truncates callers (callersData.truncated=true) with ample --budget,
  //    Priority #5 usages are STILL admitted!
  const maxCallersWithUsages = await mod.packWithExtractor(
    {
      documentSymbols: async () => [sym("run", 12, 0, 0, { defLine: 0, selChar: 16 })],
      callers: async () => ({
        status: "ok",
        result: {
          symbol: "run",
          file: paths["work.ts"],
          line: 1,
          languageId: "typescript",
          callers: [
            { name: "c1", file: paths["c.ts"], line: 1, column: 1, callerDefLine: 1, inWorkspace: true, snippet: "c1()" },
          ],
          blastCount: 5,
          provenZero: false,
          truncated: true,
          usages: [{ file: paths["c.ts"], startLine: 1, endLine: 1, text: "run()" }],
        },
      }),
    },
    {
      file: paths["work.ts"],
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "run" },
      budget: 12000,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 1,
      noShapes: true,
      noReach: true,
      noCallers: false,
      usages: true,
    },
  );
  assert.strictEqual(maxCallersWithUsages.status, "ok");
  assert.strictEqual(maxCallersWithUsages.result.callers.truncated, true);
  assert.strictEqual(maxCallersWithUsages.result.callers.usages.length, 1);
  assert.strictEqual(maxCallersWithUsages.result.budget.truncated, false);
  assert.deepStrictEqual(maxCallersWithUsages.result.budget.dropped, [{ section: "callers", cause: "truncated" }]);
});

// ===========================================================================
// 11. Round 2 hardening: identical-body Go root shapes, mismatched/hyphenated
//     Go package clauses, Rust lifetimes, TS/Go/Python complex signatures
// ===========================================================================

test("packWithExtractor preserves distinct Go root shapes with byte-identical struct bodies while still deduplicating shared transitive/alias defs", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "go.mod": "module example.com/idbody\n\ngo 1.22\n",
    "alpha/meta.go": "package alpha\ntype Meta struct {\n\tID int\n}\nfunc (m *Meta) AlphaOnly() string { return \"a\" }\n",
    "beta/meta.go": "package beta\ntype Meta struct {\n\tID int\n}\nfunc (m *Meta) BetaOnly() string { return \"b\" }\n",
    "main.go": [
      "package main",
      "",
      'import (',
      '\t"example.com/idbody/alpha"',
      '\t"example.com/idbody/beta"',
      ")",
      "",
      "type Meta struct {",
      "\tID int",
      "}",
      "",
      "func Compare(a alpha.Meta, b beta.Meta, c Meta) bool {",
      "\treturn a.ID == b.ID && b.ID == c.ID",
      "}",
      "",
    ].join("\n"),
    "alias.ts": [
      "export function useAlias(a: SharedInfo, b: AliasInfo): void { void a; void b; }",
      "",
    ].join("\n"),
  });

  const sharedDef = "type Meta struct {\n\tID int\n}";
  const goHandle = {
    documentSymbols: async () => [sym("Compare", 12, 11, 13, { defLine: 11, selChar: 5 })],
    shape: async (p) => {
      if (p.typeName === "alpha.Meta") {
        return {
          status: "ok",
          shape: {
            typeName: "alpha.Meta",
            languageId: "go",
            definedIn: paths["alpha/meta.go"],
            definedLine: 2,
            defs: [{ name: "Meta", def: sharedDef }],
            block: `Methods of \`Meta\`:\n  AlphaOnly() string\n\n${sharedDef}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "beta.Meta") {
        return {
          status: "ok",
          shape: {
            typeName: "beta.Meta",
            languageId: "go",
            definedIn: paths["beta/meta.go"],
            definedLine: 2,
            defs: [{ name: "Meta", def: sharedDef }],
            block: `Methods of \`Meta\`:\n  BetaOnly() string\n\n${sharedDef}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "Meta") {
        return {
          status: "ok",
          shape: {
            typeName: "Meta",
            languageId: "go",
            definedIn: paths["main.go"],
            definedLine: 8,
            defs: [{ name: "Meta", def: sharedDef }],
            block: `Methods of \`Meta\`:\n  LocalOnly() string\n\n${sharedDef}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      return { status: "not-found" };
    },
  };

  const out = await mod.packWithExtractor(goHandle, {
    file: paths["main.go"],
    languageId: "go",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "Compare" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: true,
    noCallers: true,
    usages: false,
  });

  assert.strictEqual(out.status, "ok");
  assert.deepStrictEqual(
    out.result.shapes.map((s) => s.typeName),
    ["alpha.Meta", "beta.Meta", "Meta"],
  );
  assert.ok(out.result.shapes[0].block.includes("AlphaOnly"));
  assert.ok(out.result.shapes[1].block.includes("BetaOnly"));
  assert.ok(out.result.shapes[2].block.includes("LocalOnly"));

  // Genuine alias expansion (`AliasInfo` resolving to already-emitted `SharedInfo` def) still dedups.
  const aliasDef = "interface SharedInfo { id: string; }";
  const aliasOut = await mod.packWithExtractor(
    {
      documentSymbols: async () => [sym("useAlias", 12, 0, 0, { defLine: 0, selChar: 16 })],
      shape: async (p) => ({
        status: "ok",
        shape: {
          typeName: p.typeName,
          languageId: "typescript",
          definedIn: paths["alias.ts"],
          definedLine: 1,
          defs: [{ name: "SharedInfo", def: aliasDef }],
          block: aliasDef,
          dropped: [],
          droppedBy: [],
        },
      }),
    },
    {
      file: paths["alias.ts"],
      languageId: "typescript",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "useAlias" },
      budget: 12000,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      noShapes: false,
      noReach: true,
      noCallers: true,
      usages: false,
    },
  );
  assert.strictEqual(aliasOut.status, "ok");
  assert.deepStrictEqual(
    aliasOut.result.shapes.map((s) => s.typeName),
    ["SharedInfo"],
  );
});

test("discoverLocalGoPackageClauses + minePackTypeCandidates qualify unaliased mismatched/hyphenated Go packages and support ambiguity retry", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "go.mod": "module example.com/pkgdisc\n\ngo 1.22\n",
    "dir_alpha/ignored.go": "//go:build ignore\n\npackage wrongpkg\n",
    "dir_alpha/policy_test.go": "package realcfg_test\n",
    "dir_alpha/policy.go": "// Leading doc comment mentioning package fake\npackage realcfg\n\ntype Policy struct { Rule string }\n",
    "my-opts/flag.go": "package myopts\n\ntype Flag struct { On bool }\n",
    "sub/main.go": [
      "package sub",
      "",
      "import (",
      '\t"example.com/pkgdisc/dir_alpha"',
      '\t"example.com/pkgdisc/my-opts"',
      ")",
      "",
      "type Policy struct { Local string }",
      "",
      "func Run(a realcfg.Policy, b Policy, f myopts.Flag) bool {",
      "\treturn a.Rule != b.Local && f.On",
      "}",
      "",
      "func Shadowed(realcfg int) int {",
      "\treturn realcfg",
      "}",
      "",
    ].join("\n"),
  });

  const fullText = fs.readFileSync(paths["sub/main.go"], "utf8");
  const discovered = mod.discoverLocalGoPackageClauses(paths["sub/main.go"], dir, fullText);
  assert.strictEqual(discovered.get("example.com/pkgdisc/dir_alpha"), "realcfg");
  assert.strictEqual(discovered.get("example.com/pkgdisc/my-opts"), "myopts");

  const mined = mod.minePackTypeCandidates({
    languageId: "go",
    symbol: "Run",
    signature: "func Run(a realcfg.Policy, b Policy, f myopts.Flag) bool",
    docComment: "",
    code: "func Run(a realcfg.Policy, b Policy, f myopts.Flag) bool {\n\treturn a.Rule != b.Local && f.On\n}",
    fullText,
    goImportPackageByPath: discovered,
  });
  assert.deepStrictEqual(mined, ["realcfg.Policy", "Policy", "myopts.Flag"]);

  // Shadowing guard still fires for discovered package names.
  const shadowed = mod.minePackTypeCandidates({
    languageId: "go",
    symbol: "Shadowed",
    signature: "func Shadowed(realcfg LocalHolder) int",
    docComment: "",
    code: "func Shadowed(realcfg LocalHolder) int {\n\treturn realcfg.IgnoredField\n}",
    fullText,
    goImportPackageByPath: discovered,
  });
  assert.strictEqual(shadowed.includes("realcfg.IgnoredField"), false);
  assert.strictEqual(shadowed.includes("IgnoredField"), false);

  // Ambiguity retry upgrades compact `realcfg.Policy` -> `example.com/pkgdisc/dir_alpha.Policy`.
  const queries = [];
  const out = await mod.packWithExtractor(
    {
      documentSymbols: async () => [sym("Run", 12, 9, 11, { defLine: 9, selChar: 5 })],
      shape: async (p) => {
        queries.push(p.typeName);
        if (p.typeName === "realcfg.Policy") {
          return { status: "ambiguous", candidates: [] };
        }
        const def = `type ${p.typeName.split(".").pop()} struct {}`;
        return {
          status: "ok",
          shape: {
            typeName: p.typeName,
            languageId: "go",
            definedIn: p.typeName.includes("dir_alpha")
              ? paths["dir_alpha/policy.go"]
              : p.typeName === "myopts.Flag"
                ? paths["my-opts/flag.go"]
                : paths["sub/main.go"],
            definedLine: 1,
            defs: [{ name: p.typeName.split(".").pop(), def }],
            block: `${p.typeName}\n${def}`,
            dropped: [],
            droppedBy: [],
          },
        };
      },
    },
    {
      file: paths["sub/main.go"],
      languageId: "go",
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: "Run" },
      budget: 12000,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      noShapes: false,
      noReach: true,
      noCallers: true,
      usages: false,
    },
  );
  assert.strictEqual(out.status, "ok");
  assert.deepStrictEqual(queries, [
    "realcfg.Policy",
    "example.com/pkgdisc/dir_alpha.Policy",
    "Policy",
    "myopts.Flag",
  ]);
  assert.deepStrictEqual(
    out.result.shapes.map((s) => s.typeName),
    ["realcfg.Policy", "Policy", "myopts.Flag"],
  );
});

test("packWithExtractor handles Rust lifetimes/char literals, TS inline object returns, Go multi-line inline returns, and Python multi-line decorators", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "rust_lt.rs": [
      "pub fn peek_static(buf: &'static InputBuf) -> OutputItem { let _ = Kind::Fast; OutputItem { val: buf.len } }",
      "pub fn peek_lt<'a, 'b>(buf: &'a InputBuf, _c: char) -> &'b OutputItem { let _ = '{'; let _ = Kind::Fast; todo!() }",
      "pub fn loop_static(buf: &'static InputBuf) -> OutputItem {",
      "    // Don't drop `CommentType`",
      "    'outer: loop {",
      "        let _ = Kind::Fast;",
      "        break 'outer;",
      "    }",
      "    OutputItem { val: buf.len }",
      "}",
      "",
    ].join("\n"),
    "ts_obj.ts": [
      "export const arrowObjRetUnion = (req: Req): { item: PrimaryItem } | FallbackItem => ({ f: req.id });",
      "export function singleObjNestedUnion(req: Req): { item: PrimaryItem | SecondaryItem } | FallbackItem {",
      "  return { f: req.id };",
      "}",
      "export function multilineObjRet(req: Req): {",
      "  item: PrimaryItem;",
      "  alt: SecondaryItem | FallbackItem;",
      "} {",
      "  return { item: { p: 1 }, alt: { f: req.id } };",
      "}",
      "export function fnReturningObj(req: Req): (x: ArgType) => { item: PrimaryItem } | FallbackItem {",
      "  return () => ({ f: req.id });",
      "}",
      "",
    ].join("\n"),
    "go_multi.go": [
      "package main",
      "func MultilineStruct(in GoIn) struct {",
      "\tExtra GoOut",
      "} {",
      "\treturn struct{ Extra GoOut }{}",
      "}",
      "func MultilineIface(in GoIn) interface {",
      "\tDo(o GoOut)",
      "} {",
      "\treturn nil",
      "}",
      "",
    ].join("\n"),
    "py_dec.py": [
      "# Leading comment mentioning `DocHint`.",
      "@retry(",
      "    predicate=lambda err: err is not None,",
      ")",
      "def with_multiline_dec(",
      "    reqs: list[OrderReq],  # inline sig comment",
      ") -> OrderRes | FallbackRes:",
      '    """Handle order."""',
      "    return OrderRes()",
      "",
    ].join("\n"),
  });

  const makeEchoHandle = (symbols, languageId, filePath, rejectNames = new Set()) => ({
    documentSymbols: async () => symbols,
    shape: async (p) => {
      if (rejectNames.has(p.typeName)) {
        return { status: "not-found" };
      }
      const def = `type ${p.typeName}`;
      return {
        status: "ok",
        shape: {
          typeName: p.typeName,
          languageId,
          definedIn: filePath,
          definedLine: 1,
          defs: [{ name: p.typeName, def }],
          block: def,
          dropped: [],
          droppedBy: [],
        },
      };
    },
  });

  const cases = [
    {
      label: "Rust &'static lifetime",
      file: paths["rust_lt.rs"],
      languageId: "rust",
      symbols: [sym("peek_static", 12, 0, 0, { defLine: 0, selChar: 7 })],
      symbolSpec: "peek_static",
      rejectNames: new Set(["Fast"]),
      want: ["InputBuf", "OutputItem", "Kind"],
      forbidDropped: ["Fast"],
    },
    {
      label: "Rust <'a, 'b> + char literal",
      file: paths["rust_lt.rs"],
      languageId: "rust",
      symbols: [sym("peek_lt", 12, 1, 1, { defLine: 1, selChar: 7 })],
      symbolSpec: "peek_lt",
      rejectNames: new Set(["Fast"]),
      want: ["InputBuf", "OutputItem", "Kind"],
      forbidDropped: ["Fast"],
    },
    {
      label: "Rust multi-line &'static + 'outer loop label + apostrophe comment",
      file: paths["rust_lt.rs"],
      languageId: "rust",
      symbols: [sym("loop_static", 12, 2, 9, { defLine: 2, selChar: 7 })],
      symbolSpec: "loop_static",
      rejectNames: new Set(["Fast"]),
      want: ["InputBuf", "OutputItem", "Kind", "CommentType"],
      forbidDropped: ["Fast"],
    },
    {
      label: "TS arrow inline object return + union",
      file: paths["ts_obj.ts"],
      languageId: "typescript",
      symbols: [sym("arrowObjRetUnion", 14, 0, 0, { defLine: 0, selChar: 13 })],
      symbolSpec: "arrowObjRetUnion",
      want: ["Req", "PrimaryItem", "FallbackItem"],
    },
    {
      label: "TS inline object return with nested union",
      file: paths["ts_obj.ts"],
      languageId: "typescript",
      symbols: [sym("singleObjNestedUnion", 12, 1, 3, { defLine: 1, selChar: 16 })],
      symbolSpec: "singleObjNestedUnion",
      want: ["Req", "PrimaryItem", "SecondaryItem", "FallbackItem"],
    },
    {
      label: "TS multi-line inline object return",
      file: paths["ts_obj.ts"],
      languageId: "typescript",
      symbols: [sym("multilineObjRet", 12, 4, 9, { defLine: 4, selChar: 16 })],
      symbolSpec: "multilineObjRet",
      want: ["Req", "PrimaryItem", "SecondaryItem", "FallbackItem"],
    },
    {
      label: "TS function returning function-type with inline object union",
      file: paths["ts_obj.ts"],
      languageId: "typescript",
      symbols: [sym("fnReturningObj", 12, 10, 12, { defLine: 10, selChar: 16 })],
      symbolSpec: "fnReturningObj",
      want: ["Req", "ArgType", "PrimaryItem", "FallbackItem"],
    },
    {
      label: "Go multi-line inline struct return",
      file: paths["go_multi.go"],
      languageId: "go",
      symbols: [sym("MultilineStruct", 12, 1, 5, { defLine: 1, selChar: 5 })],
      symbolSpec: "MultilineStruct",
      want: ["GoIn", "GoOut"],
    },
    {
      label: "Go multi-line inline interface return",
      file: paths["go_multi.go"],
      languageId: "go",
      symbols: [sym("MultilineIface", 12, 6, 10, { defLine: 6, selChar: 5 })],
      symbolSpec: "MultilineIface",
      want: ["GoIn", "GoOut"],
    },
    {
      label: "Python multi-line decorator with lambda colon + leading # comment",
      file: paths["py_dec.py"],
      languageId: "python",
      symbols: [sym("with_multiline_dec", 12, 4, 8, { defLine: 4, selChar: 4 })],
      symbolSpec: "with_multiline_dec",
      want: ["OrderReq", "OrderRes", "FallbackRes", "DocHint"],
    },
  ];

  for (const c of cases) {
    const out = await mod.packWithExtractor(makeEchoHandle(c.symbols, c.languageId, c.file, c.rejectNames), {
      file: c.file,
      languageId: c.languageId,
      projectRoot: dir,
      workspaceRoot: dir,
      target: { kind: "symbol", symbolSpec: c.symbolSpec },
      budget: 12000,
      maxTypes: 16,
      maxLines: 0,
      maxCallers: 50,
      noShapes: false,
      noReach: true,
      noCallers: true,
      usages: false,
    });
    assert.strictEqual(out.status, "ok", `[${c.label}] expected ok`);
    const names = out.result.shapes.map((s) => s.typeName);
    for (const want of c.want) {
      assert.ok(names.includes(want), `[${c.label}] expected ${want} in ${JSON.stringify(names)}`);
    }
    for (const forbid of c.forbidDropped ?? []) {
      assert.strictEqual(
        out.result.budget.dropped.some((d) => d.name === forbid),
        false,
        `[${c.label}] must not drop ${forbid}; got ${JSON.stringify(out.result.budget.dropped)}`,
      );
    }
  }
});

// ===========================================================================
// 12. Round 3 hardening: Rust raw strings & nested block comments, TS const
//     function expressions / type predicates / conditionals / typed class arrow
//     properties, and transitive-vs-local & Go qualified-nested deduplication
// ===========================================================================

test("packWithExtractor handles Rust raw strings and nested block comments without blanking body types or leaking fake types", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "raw.rs": [
      "pub fn raw_multi<'a>(req: &'a Request) -> Response {",
      '    let _sql = r#"',
      "        SELECT 'ok",
      '    "#;',
      "    let _e = Extra { n: req.id };",
      "    Response { ok: true }",
      "}",
      "pub fn raw_byte(req: &Request) -> Response {",
      '    let _b = br#"',
      "        don't break",
      '    "#;',
      "    let _e = Extra { n: req.id };",
      "    Response { ok: true }",
      "}",
      "pub fn raw_same_line(req: &Request) -> Response {",
      '    let _ = (r#"hello"#, Extra { n: req.id });',
      "    Response { ok: true }",
      "}",
      "pub fn raw_backslash(req: &Request) -> Response {",
      '    let _p = r"C:\\";',
      "    let _e = Extra { n: req.id };",
      "    Response { ok: true }",
      "}",
      "pub fn raw_fake_type(req: &Request) -> Response {",
      '    let _doc = r#"',
      "        FakeRawType::Ghost",
      '    "#;',
      "    let _e = Extra { n: req.id };",
      "    Response { ok: true }",
      "}",
      "pub fn nested_comment(req: &Request) -> Response {",
      "    /* outer /* inner */ don't panic `NestedDocType` */",
      "    let _e = Extra { n: req.id };",
      "    Response { ok: true }",
      "}",
      "",
    ].join("\n"),
  });

  const cases = [
    { name: "raw_multi", start: 0, end: 6, want: ["Request", "Response", "Extra"] },
    { name: "raw_byte", start: 7, end: 13, want: ["Request", "Response", "Extra"] },
    { name: "raw_same_line", start: 14, end: 17, want: ["Request", "Response", "Extra"] },
    { name: "raw_backslash", start: 18, end: 22, want: ["Request", "Response", "Extra"] },
    { name: "raw_fake_type", start: 23, end: 29, want: ["Request", "Response", "Extra"], forbid: ["FakeRawType"] },
    { name: "nested_comment", start: 30, end: 34, want: ["Request", "Response", "Extra", "NestedDocType"] },
  ];

  for (const c of cases) {
    const out = await mod.packWithExtractor(
      {
        documentSymbols: async () => [sym(c.name, 12, c.start, c.end, { defLine: c.start, selChar: 7 })],
        shape: async (p) => {
          if (p.typeName === "FakeRawType") {
            return { status: "not-found" };
          }
          const def = `pub struct ${p.typeName} {}`;
          return {
            status: "ok",
            shape: {
              typeName: p.typeName,
              languageId: "rust",
              definedIn: paths["raw.rs"],
              definedLine: 1,
              defs: [{ name: p.typeName, def }],
              block: def,
              dropped: [],
              droppedBy: [],
            },
          };
        },
      },
      {
        file: paths["raw.rs"],
        languageId: "rust",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: c.name },
        budget: 12000,
        maxTypes: 16,
        maxLines: 0,
        maxCallers: 50,
        noShapes: false,
        noReach: true,
        noCallers: true,
        usages: false,
      },
    );
    assert.strictEqual(out.status, "ok", `[${c.name}] expected ok`);
    const names = out.result.shapes.map((s) => s.typeName);
    for (const want of c.want) {
      assert.ok(names.includes(want), `[${c.name}] expected ${want} in ${JSON.stringify(names)}`);
    }
    for (const forbid of c.forbid ?? []) {
      assert.strictEqual(
        out.result.budget.dropped.some((d) => d.name === forbid),
        false,
        `[${c.name}] must not drop ${forbid}; got ${JSON.stringify(out.result.budget.dropped)}`,
      );
    }
  }
});

test("packWithExtractor handles TS const function expressions, type predicates, conditional returns, and typed class arrow fields", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "ts_sig.ts": [
      "export const constFnExpr = function (x: Input): (y: Mid) => Output | Fallback {",
      "  return (_y) => ({ result: x.id });",
      "};",
      'export function typePred(x: unknown): x is { tag: "ok" } | Fallback | OtherFallback {',
      "  return x !== null;",
      "}",
      "export function condRet<T>(x: T): T extends Base ? { a: Primary } | Fallback : Secondary {",
      "  return null as any;",
      "}",
      "export class Svc {",
      "  run: (x: Input) => { p: Primary } | Fallback = (x) => ({ p: { value: x.id.length } });",
      "}",
      "const obj = {",
      "  propArrow: (x: Input): Output | Fallback => { const y = 1; return { result: x.id + y }; },",
      "};",
      "",
    ].join("\n"),
  });

  const cases = [
    {
      label: "TS const function expression returning function type",
      symbols: [sym("constFnExpr", 14, 0, 2, { defLine: 0, selChar: 13 })],
      target: "constFnExpr",
      want: ["Input", "Mid", "Output", "Fallback"],
    },
    {
      label: "TS type predicate with inline object + union",
      symbols: [sym("typePred", 12, 3, 5, { defLine: 3, selChar: 16 })],
      target: "typePred",
      want: ["Fallback", "OtherFallback"],
    },
    {
      label: "TS conditional return with inline object + union",
      symbols: [sym("condRet", 12, 6, 8, { defLine: 6, selChar: 16 })],
      target: "condRet",
      want: ["Base", "Primary", "Fallback", "Secondary"],
    },
    {
      label: "TS typed class arrow property with inline object + union",
      symbols: [
        sym("Svc", 5, 9, 11, {
          defLine: 9,
          selChar: 13,
          children: [sym("run", 7, 10, 10, { defLine: 10, selChar: 2 })],
        }),
      ],
      target: "Svc.run",
      want: ["Input", "Primary", "Fallback"],
    },
    {
      label: "TS object-literal block arrow does not misclassify inner =",
      symbols: [sym("propArrow", 12, 13, 13, { defLine: 13, selChar: 2 })],
      target: "propArrow",
      want: ["Input", "Output", "Fallback"],
    },
  ];

  for (const c of cases) {
    const out = await mod.packWithExtractor(
      {
        documentSymbols: async () => c.symbols,
        shape: async (p) => {
          const def = `interface ${p.typeName} {}`;
          return {
            status: "ok",
            shape: {
              typeName: p.typeName,
              languageId: "typescript",
              definedIn: paths["ts_sig.ts"],
              definedLine: 1,
              defs: [{ name: p.typeName, def }],
              block: def,
              dropped: [],
              droppedBy: [],
            },
          };
        },
      },
      {
        file: paths["ts_sig.ts"],
        languageId: "typescript",
        projectRoot: dir,
        workspaceRoot: dir,
        target: { kind: "symbol", symbolSpec: c.target },
        budget: 12000,
        maxTypes: 16,
        maxLines: 0,
        maxCallers: 50,
        noShapes: false,
        noReach: true,
        noCallers: true,
        usages: false,
      },
    );
    assert.strictEqual(out.status, "ok", `[${c.label}] expected ok`);
    const names = out.result.shapes.map((s) => s.typeName);
    for (const want of c.want) {
      assert.ok(names.includes(want), `[${c.label}] expected ${want} in ${JSON.stringify(names)}`);
    }
  }
});

test("packWithExtractor preserves local parameter types masked by transitive defs and deduplicates Go qualified nested types", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "go.mod": "module example.com/p2cf3\n\ngo 1.22\n",
    "alpha/alpha.go": [
      "package alpha",
      "type Meta struct { AlphaTag string }",
      "type Shared struct { Code int }",
      "type Holder struct { S Shared }",
      "",
    ].join("\n"),
    "main.go": [
      "package main",
      'import "example.com/p2cf3/alpha"',
      "type Meta struct { LocalFlag bool }",
      "type Wrapper struct { Remote alpha.Meta }",
      "func ProcessLocalAndWrapped(w Wrapper, m Meta) bool { return m.LocalFlag && len(w.Remote.AlphaTag) > 0 }",
      "func ProcessHolderAndShared(h alpha.Holder, s alpha.Shared) int { return h.S.Code + s.Code }",
      "",
    ].join("\n"),
  });

  const remoteMetaDef = "type Meta struct {\n\tAlphaTag string\n}";
  const localMetaDef = "type Meta struct {\n\tLocalFlag bool\n}";
  const wrapperDef = "type Wrapper struct {\n\tRemote alpha.Meta\n}";
  const sharedDef = "type Shared struct {\n\tCode int\n}";
  const holderDef = "type Holder struct {\n\tS Shared\n}";

  const goHandle = {
    documentSymbols: async () => [
      sym("ProcessLocalAndWrapped", 12, 4, 4, { defLine: 4, selChar: 5 }),
      sym("ProcessHolderAndShared", 12, 5, 5, { defLine: 5, selChar: 5 }),
    ],
    shape: async (p) => {
      if (p.typeName === "Wrapper") {
        return {
          status: "ok",
          shape: {
            typeName: "Wrapper",
            languageId: "go",
            definedIn: paths["main.go"],
            definedLine: 4,
            defs: [
              { name: "Wrapper", def: wrapperDef },
              { name: "Meta", def: remoteMetaDef },
            ],
            block: `${wrapperDef}\n\n${remoteMetaDef}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "Meta") {
        return {
          status: "ok",
          shape: {
            typeName: "Meta",
            languageId: "go",
            definedIn: paths["main.go"],
            definedLine: 3,
            defs: [{ name: "Meta", def: localMetaDef }],
            block: localMetaDef,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "alpha.Holder") {
        return {
          status: "ok",
          shape: {
            typeName: "alpha.Holder",
            languageId: "go",
            definedIn: paths["alpha/alpha.go"],
            definedLine: 4,
            defs: [
              { name: "Holder", def: holderDef },
              { name: "Shared", def: sharedDef },
            ],
            block: `${holderDef}\n\n${sharedDef}`,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      if (p.typeName === "alpha.Shared") {
        return {
          status: "ok",
          shape: {
            typeName: "alpha.Shared",
            languageId: "go",
            definedIn: paths["alpha/alpha.go"],
            definedLine: 3,
            defs: [{ name: "Shared", def: sharedDef }],
            block: sharedDef,
            dropped: [],
            droppedBy: [],
          },
        };
      }
      return { status: "not-found" };
    },
  };

  // 1. Wrapper's transitive alpha.Meta must NOT suppress local main.Meta (LocalFlag).
  const localOut = await mod.packWithExtractor(goHandle, {
    file: paths["main.go"],
    languageId: "go",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "ProcessLocalAndWrapped" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: true,
    noCallers: true,
    usages: false,
  });
  assert.strictEqual(localOut.status, "ok");
  assert.ok(
    localOut.result.shapes.some((s) => s.block.includes("LocalFlag")),
    `expected local Meta (LocalFlag); got ${JSON.stringify(localOut.result.shapes)}`,
  );

  // 2. alpha.Holder + alpha.Shared emits Shared exactly once across shapes.
  const dedupOut = await mod.packWithExtractor(goHandle, {
    file: paths["main.go"],
    languageId: "go",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "ProcessHolderAndShared" },
    budget: 12000,
    maxTypes: 16,
    maxLines: 0,
    maxCallers: 50,
    noShapes: false,
    noReach: true,
    noCallers: true,
    usages: false,
  });
  assert.strictEqual(dedupOut.status, "ok");
  const sharedDefs = dedupOut.result.shapes.flatMap((s) => s.defs).filter((d) => d.name === "Shared");
  assert.strictEqual(sharedDefs.length, 1);
  assert.deepStrictEqual(
    dedupOut.result.shapes.map((s) => s.typeName),
    ["alpha.Holder"],
  );
});

test("isWorkspaceOwnedFile filters workspace-relative dependency/venv/VCS dirs without touching ancestors or generic build dirs", () => {
  // Host the workspace UNDER ancestor segments named `node_modules` and `vendor`
  // to prove ancestor segments above `workspaceRoot` are never inspected.
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c83-owned-")));
  tmpDirs.push(outer);
  const ws = path.join(outer, "node_modules", "vendor", "my-ws");
  const createFile = (rel) => {
    const full = path.join(ws, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "// x\n", "utf8");
    return fs.realpathSync(full);
  };

  const allowed = [
    createFile("src/app.ts"),
    createFile("src/bin/tool.ts"),
    createFile("dist/types.d.ts"),
    createFile("target/gen.ts"),
    createFile("build/out.ts"),
    createFile("obj/item.ts"),
  ];
  for (const f of allowed) {
    assert.strictEqual(mod.isInsideWorkspace(f, ws), true, `expected inside workspace: ${f}`);
    assert.strictEqual(mod.isWorkspaceOwnedFile(f, ws), true, `expected workspace-owned: ${f}`);
  }

  const excluded = [
    createFile("node_modules/pkg/index.ts"),
    createFile("packages/web/node_modules/lib/index.d.ts"),
    createFile(".venv/lib/python3.12/site-packages/ext/__init__.py"),
    createFile("venv/lib/python3.12/site-packages/ext/__init__.py"),
    createFile("site-packages/ext/mod.py"),
    createFile("dist-packages/ext/mod.py"),
    createFile("pkg/__pycache__/mod.cpython-312.pyc"),
    createFile(".tox/py312/lib/mod.py"),
    createFile(".nox/test/lib/mod.py"),
    createFile("vendor/github.com/pkg/mod.go"),
    createFile(".git/hooks/pre-commit"),
  ];
  for (const f of excluded) {
    // `isInsideWorkspace` stays a pure canonical containment check.
    assert.strictEqual(mod.isInsideWorkspace(f, ws), true, `isInsideWorkspace must stay true for ${f}`);
    assert.strictEqual(mod.isWorkspaceOwnedFile(f, ws), false, `isWorkspaceOwnedFile must reject ${f}`);
  }

  // Symlink inside `src/` pointing into workspace `node_modules/` must still be rejected.
  const symToNm = path.join(ws, "src", "nm-link.ts");
  fs.symlinkSync(path.join(ws, "node_modules", "pkg", "index.ts"), symToNm);
  assert.strictEqual(mod.isWorkspaceOwnedFile(symToNm, ws), false);

  // Outside workspace path is rejected by both.
  const outsideFile = path.join(outer, "outside.ts");
  fs.writeFileSync(outsideFile, "// out\n", "utf8");
  assert.strictEqual(mod.isInsideWorkspace(outsideFile, ws), false);
  assert.strictEqual(mod.isWorkspaceOwnedFile(outsideFile, ws), false);
});

test("callersWithExtractor excludes node_modules/.venv from blastCount, usages, and reach while allowing same-file reach when querying inside node_modules", async () => {
  const { dir, paths } = mkTmpWorkspace({
    "src/lib.ts": [
      "export function localHelper(x: number): number { return x + 1; }",
      "export function target(x: number): number {",
      "  return extHelper(localHelper(x));",
      "}",
      "",
    ].join("\n"),
    "src/app.ts": [
      'import { target } from "./lib";',
      "export function appCaller(): number {",
      "  return target(1);",
      "}",
      "",
    ].join("\n"),
    "node_modules/fake-dep/index.ts": [
      'import { target } from "../../src/lib";',
      "export function extHelper(x: number): number { return x * 2; }",
      "export function depCaller(): number {",
      "  return extHelper(target(2));",
      "}",
      "",
    ].join("\n"),
  });

  const libUri = pathToFileURL(paths["src/lib.ts"]).href;
  const appUri = pathToFileURL(paths["src/app.ts"]).href;
  const depUri = pathToFileURL(paths["node_modules/fake-dep/index.ts"]).href;

  const targetItem = {
    name: "target",
    kind: 12,
    uri: libUri,
    range: mkRange(1, 0, 3, 1),
    selectionRange: mkRange(1, 16, 1, 22),
  };

  const fakeExtractor = {
    documentSymbols: async (uri) => {
      if (uri === libUri) {
        return [
          sym("localHelper", 12, 0, 0, { defLine: 0, selChar: 16 }),
          sym("target", 12, 1, 3, { defLine: 1, selChar: 16 }),
        ];
      }
      if (uri === depUri) {
        return [
          sym("extHelper", 12, 1, 1, { defLine: 1, selChar: 16 }),
          sym("depCaller", 12, 2, 4, { defLine: 2, selChar: 16 }),
        ];
      }
      return [];
    },
    supportsCallHierarchy: () => true,
    prepareCallHierarchy: async () => [targetItem],
    incomingCalls: async (item) => {
      if (item.uri !== libUri) return [];
      return [
        {
          from: {
            name: "depCaller",
            kind: 12,
            uri: depUri,
            range: mkRange(2, 0, 4, 1),
            selectionRange: mkRange(2, 16, 2, 25),
          },
          fromRanges: [mkRange(3, 9, 3, 15)],
        },
        {
          from: {
            name: "appCaller",
            kind: 12,
            uri: appUri,
            range: mkRange(1, 0, 3, 1),
            selectionRange: mkRange(1, 16, 1, 25),
          },
          fromRanges: [mkRange(2, 9, 2, 15)],
        },
      ];
    },
    references: async () => [
      { uri: depUri, line: 3, character: 9 },
      { uri: appUri, line: 2, character: 9 },
    ],
    definition: async (cursor) => {
      const line = fs.readFileSync(paths[cursor.uri === libUri ? "src/lib.ts" : "node_modules/fake-dep/index.ts"], "utf8").split("\n")[cursor.line] ?? "";
      const ident = line.slice(cursor.character).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
      if (ident === "extHelper") {
        return { uri: depUri, range: { startLine: 1, startCharacter: 16, endLine: 1, endCharacter: 25 } };
      }
      if (ident === "localHelper") {
        return { uri: libUri, range: { startLine: 0, startCharacter: 16, endLine: 0, endCharacter: 27 } };
      }
      return undefined;
    },
  };

  const out = await mod.callersWithExtractor(fakeExtractor, {
    file: paths["src/lib.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "target" },
    usages: true,
    reach: true,
    maxCallers: 50,
  });

  assert.strictEqual(out.status, "ok");
  assert.strictEqual(out.result.blastCount, 1);
  // Real workspace caller sorts first with inWorkspace: true; node_modules caller is inWorkspace: false.
  assert.strictEqual(out.result.callers[0].name, "appCaller");
  assert.strictEqual(out.result.callers[0].inWorkspace, true);
  const depCaller = out.result.callers.find((c) => c.name === "depCaller");
  assert.ok(depCaller);
  assert.strictEqual(depCaller.inWorkspace, false);
  // Usages strictly exclude node_modules.
  assert.ok(out.result.usages.every((u) => !u.file.includes("node_modules")));
  assert.strictEqual(out.result.usages.length, 1);
  // Reach strictly excludes node_modules extHelper while keeping localHelper.
  assert.deepStrictEqual(
    out.result.reach.map((r) => r.name),
    ["localHelper"],
  );

  // When explicitly querying a target file that itself lives inside node_modules/,
  // same-file callees (`extHelper`) remain reachable.
  const depOut = await mod.callersWithExtractor(fakeExtractor, {
    file: paths["node_modules/fake-dep/index.ts"],
    languageId: "typescript",
    projectRoot: dir,
    workspaceRoot: dir,
    target: { kind: "symbol", symbolSpec: "depCaller" },
    usages: false,
    reach: true,
    maxCallers: 50,
    skipCallers: true,
  });
  assert.strictEqual(depOut.status, "ok");
  assert.ok(
    depOut.result.reach.some((r) => r.name === "extHelper"),
    `expected same-file reach extHelper inside explicitly queried node_modules file; got ${JSON.stringify(depOut.result.reach)}`,
  );
});
