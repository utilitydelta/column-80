// White-box unit tests for the Phase 2 shared stdio transport surface
// (docs/c80-cli/01-daemon-verify-shape/goal.md, Phase 2).
//
// These bind only to the public methods the daemon calls — trackedUris,
// ensureOpen, closeDocument, notifyWatchedFiles — plus the URI construction
// that the document notifications prove. No live language server is involved:
// the process seam is a fake ChildProcess whose stdin records every framed
// message, so we assert the wire the transports actually emit.
//
// Run: SKIP_LIVE=1 node --test test/c80p2-transports.test.cjs

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { bundleCore } = require("./.blind-util.cjs");

let mod = {};
let cleanup = () => {};
let bundleError;
try {
  ({ mod, cleanup } = bundleCore(
    "c80p2-transports",
    `export { RaLspExtractor } from "../src/core/raLspClient";\n` +
      `export { GoLspExtractor } from "../src/core/goLspExtractor";\n` +
      `export { PyLspExtractor } from "../src/core/pyLspExtractor";\n` +
      `export { CsLspExtractor } from "../src/core/csLspExtractor";\n`
  ));
} catch (e) {
  bundleError = e;
}

const { RaLspExtractor, GoLspExtractor, PyLspExtractor, CsLspExtractor } = mod;

test("bundle: all four stdio transports export", () => {
  if (bundleError) assert.fail(`the stdio transport bundle failed: ${bundleError.message}`);
  for (const [name, cls] of Object.entries({ RaLspExtractor, GoLspExtractor, PyLspExtractor, CsLspExtractor })) {
    assert.strictEqual(typeof cls, "function", `${name} must be a class`);
  }
});

const gtest = (name, fn) =>
  test(name, (ctx) => {
    if (bundleError) return ctx.skip("bundle failed; see the bundle test");
    return fn(ctx);
  });

// A ChildProcess-shaped seam: every stream registration is inert and stdin is
// a transcript. The transports are constructed directly (their TS `private`
// constructor is a compile-time visibility, not a runtime one) so no server is
// spawned.
function fakeProc() {
  const writes = [];
  return {
    writes,
    stdout: { on() {} },
    stderr: { on() {} },
    on() {},
    stdin: {
      write(chunk) {
        writes.push(String(chunk));
      },
    },
  };
}

function messages(proc) {
  const stream = proc.writes.join("");
  const out = [];
  const header = /Content-Length: (\d+)\r\n\r\n/g;
  let m;
  while ((m = header.exec(stream)) !== null) {
    const start = header.lastIndex;
    const body = stream.slice(start, start + Number(m[1]));
    out.push(JSON.parse(body));
    header.lastIndex = start + Number(m[1]);
  }
  return out;
}

function methods(proc) {
  return messages(proc).map((m) => m.method);
}

function makeExtractor(kind) {
  switch (kind) {
    case "ra":
      return new RaLspExtractor(fakeProc());
    case "go":
      return new GoLspExtractor(fakeProc());
    case "py":
      return new PyLspExtractor(fakeProc(), undefined, "openFilesOnly");
    case "cs":
      return new CsLspExtractor(fakeProc(), os.tmpdir());
    default:
      throw new Error(`unknown kind ${kind}`);
  }
}

for (const kind of ["ra", "go", "py", "cs"]) {
  gtest(`${kind}: exposes the shared document/watch surface`, () => {
    const ex = makeExtractor(kind);
    for (const method of ["trackedUris", "ensureOpen", "closeDocument", "notifyWatchedFiles"]) {
      assert.strictEqual(typeof ex[method], "function", `${kind}.${method} must be public`);
    }
  });
}

for (const kind of ["ra", "go", "py", "cs"]) {
  gtest(`${kind}: ensureOpen/closeDocument are idempotent and tracked`, () => {
    const ex = makeExtractor(kind);
    const uri = pathToFileURL(path.join(os.tmpdir(), "c80-p2", `sample.${kind}`)).href;

    ex.ensureOpen(uri, "let a = 1;\n");
    assert.deepStrictEqual(ex.trackedUris(), [uri]);
    assert.deepStrictEqual(methods(ex.proc), ["textDocument/didOpen"]);

    // Identical text is a no-op.
    ex.ensureOpen(uri, "let a = 1;\n");
    assert.deepStrictEqual(methods(ex.proc), ["textDocument/didOpen"]);

    // Changed text becomes exactly one didChange.
    ex.ensureOpen(uri, "let a = 2;\n");
    assert.deepStrictEqual(methods(ex.proc), ["textDocument/didOpen", "textDocument/didChange"]);

    // closeDocument sends didClose and drops the URI everywhere.
    ex.closeDocument(uri);
    assert.deepStrictEqual(ex.trackedUris(), []);
    assert.deepStrictEqual(methods(ex.proc), [
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didClose",
    ]);

    // Idempotent: a second close sends nothing.
    ex.closeDocument(uri);
    assert.strictEqual(methods(ex.proc).filter((m) => m === "textDocument/didClose").length, 1);

    // Re-opening after a close is a fresh didOpen, not a didChange.
    ex.ensureOpen(uri, "let a = 3;\n");
    assert.deepStrictEqual(ex.trackedUris(), [uri]);
    assert.strictEqual(methods(ex.proc).filter((m) => m === "textDocument/didOpen").length, 2);
  });
}

gtest("URI construction: plain and spaced paths are file:/// pathToFileURL output", () => {
  const ex = makeExtractor("ra");
  const plain = path.join(os.tmpdir(), "c80-p2", "plain.rs");
  const spaced = path.join(os.tmpdir(), "c80 p2", "a b.rs");
  ex.ensureOpen(pathToFileURL(plain).href, "fn a() {}\n");
  ex.ensureOpen(pathToFileURL(spaced).href, "fn b() {}\n");

  const opens = messages(ex.proc).filter((m) => m.method === "textDocument/didOpen");
  assert.strictEqual(opens.length, 2);
  assert.strictEqual(opens[0].params.textDocument.uri, pathToFileURL(plain).href);
  assert.strictEqual(opens[1].params.textDocument.uri, pathToFileURL(spaced).href);
  assert.ok(opens[0].params.textDocument.uri.startsWith("file:///"));
  assert.ok(opens[1].params.textDocument.uri.includes("%20"), "spaces are percent-encoded");
});

gtest("notifyWatchedFiles sends workspace/didChangeWatchedFiles unconditionally", () => {
  const ex = makeExtractor("go");
  const changes = [
    { uri: "file:///tmp/c80-p2/a.go", type: 2 },
    { uri: "file:///tmp/c80-p2/b.go", type: 3 },
  ];
  ex.notifyWatchedFiles(changes);
  const sent = messages(ex.proc);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].method, "workspace/didChangeWatchedFiles");
  assert.deepStrictEqual(sent[0].params.changes, changes);
});

test.after(() => cleanup());
