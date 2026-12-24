"use strict";
// Blind contract test: `c80 outline --json --comments` puts `isTest: true` on test code and nothing on the rest.
// Written from the contract alone. Real CLI, real language servers. C80_BIN picks another build of the CLI.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const BIN = process.env.C80_BIN ? path.resolve(process.env.C80_BIN) : path.join(REPO_ROOT, "dist", "c80.cjs");
const skipCli = fs.existsSync(BIN) ? false : `${BIN} missing; run npm run build:cli`;

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-outline-marks-")));
const runtimeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "c80-om-rt-")));
const env = { ...process.env, C80_RUNTIME_DIR: runtimeDir };

/** The SDK folder. Roslyn's launcher finds a Homebrew .NET only through DOTNET_ROOT. */
function dotnetRoot() {
  const out = spawnSync("dotnet", ["--list-runtimes"], { encoding: "utf8" });
  return /\[(.+)[\\/]shared[\\/]/.exec(out.stdout ?? "")?.[1];
}
const dotnet = dotnetRoot();
if (dotnet && !env.DOTNET_ROOT) env.DOTNET_ROOT = dotnet;

// ---------------------------------------------------------------------------
// The table. `marked` and `plain` hold qualified names; together they are every symbol of the file.
// `open` names a symbol the contract does not settle: it must be there, either way.
// ---------------------------------------------------------------------------

const RUST_ONE = "pub struct Slot {\n    pub id: u32,\n}\npub fn helper() {}\n";
const RUST_ONE_NAMES = ["Slot", "Slot::id", "helper"];
const TS_ONE = "export class Slot {\n  id = 1;\n  read() {\n    return this.id;\n  }\n}\nexport function helper() {}\nexport { far as aid } from './far';\n";
const TS_ONE_NAMES = ["Slot", "Slot.id", "Slot.read", "helper", "{ far as aid }"];
const JS_ONE = "export class Slot {\n  read() {\n    return 1;\n  }\n}\nexport function helper() {}\n";
const JS_ONE_NAMES = ["Slot", "Slot.read", "helper"];
const PY_ONE = "LIMIT = 1\n\n\nclass Slot:\n    def read(self):\n        return 1\n\n\ndef helper():\n    return 1\n";
const PY_ONE_NAMES = ["LIMIT", "Slot", "Slot.read", "helper"];
const GO_ONE = "package slot\n\ntype Slot struct {\n\tID int\n}\n\nfunc Helper() int { return 1 }\n";
const GO_ONE_NAMES = ["Slot", "Slot.ID", "Helper"];
const CS_ONE = "namespace Acme;\n\npublic class Slot\n{\n    public int Id;\n    public int Read() { return Id; }\n}\n";
const CS_ONE_NAMES = ["Slot", "Slot.Id", "Slot.Read"];

const whole = (names, text) => (file) => ({ file, text, marked: names, plain: [] });
const none = (names, text) => (file) => ({ file, text, marked: [], plain: names });

const LANGS = {
  rust: {
    dir: "rust",
    setup: { "Cargo.toml": '[package]\nname = "marks"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\nx = []\ntest = []\n\n[workspace]\n' },
    cases: [
      ...["tests/it.rs", "tests/common/util.rs", "src/queue/tests.rs", "src/queue_test.rs", "src/queue_tests.rs"].map(whole(RUST_ONE_NAMES, RUST_ONE)),
      ...["src/latest.rs", "src/contests.rs", "src/testing/util.rs", "src/test_queue.rs"].map(none(RUST_ONE_NAMES, RUST_ONE)),
      {
        file: "src/items.rs",
        text: `pub struct Real {
    pub id: u32,
}

#[test]
fn bare() {}

pub fn after_bare() {}

/// Doc above.
#[test]
// a note between
#[should_panic]

fn stacked() {}

#[cfg(test)]
fn gated() {}

#[cfg(test)]
pub struct Fake {
    pub id: u32,
}

#[cfg(test)]
impl Real {
    fn peek(&self) -> u32 {
        self.id
    }
}

impl Real {
    pub fn read(&self) -> u32 {
        self.id
    }

    #[cfg(test)]
    pub fn poke(&self) {}

    pub fn write(&self) {}
}

pub enum State {
    On,
    #[cfg(test)]
    Faked,
    Off,
}

#[cfg(test)]
pub use std::fmt::Debug as Shown;

pub use std::fmt::Display as Printed;

#[cfg(test)]
const LIMIT: u32 = 1;

pub const MAX: u32 = 2;
`,
        marked: ["bare", "stacked", "gated", "Fake", "Fake::id", "impl Real", "Real::peek", "Real::poke", "State::Faked", "Shown", "LIMIT"],
        plain: ["Real", "Real::id", "after_bare", "impl Real", "Real::read", "Real::write", "State", "State::On", "State::Off", "Printed", "MAX"],
      },
      {
        file: "src/modules.rs",
        text: `pub fn real() {}

pub mod outer {
    pub fn kept() {}

    #[cfg(test)]
    mod checks {
        struct Rig {
            id: u32,
        }

        impl Rig {
            fn start(&self) {}
        }

        #[cfg(not(test))]
        fn still_inside() {}

        mod deeper {
            #[test]
            fn case() {}
        }
    }

    pub fn also_kept() {}
}

pub mod tests {
    pub fn only_named_so() {}
}

pub fn test_named_so() {}
`,
        marked: [
          "outer::checks", "outer::checks::Rig", "outer::checks::Rig::id", "impl Rig", "outer::checks::Rig::start",
          "outer::checks::still_inside", "outer::checks::deeper", "outer::checks::deeper::case",
        ],
        plain: ["real", "outer", "outer::kept", "outer::also_kept", "tests", "tests::only_named_so", "test_named_so"],
      },
      {
        file: "src/predicates.rs",
        text: `#[cfg(not(test))]
pub fn shipped() {}

#[cfg(any(test, feature = "x"))]
pub fn either() {}

#[cfg(all(test, feature = "x"))]
pub fn both() {}

#[cfg(all(feature = "x", test))]
pub mod both_mod {
    pub fn inner() {}
}

#[cfg(
    all(
        test,
        unix,
    )
)]
pub fn spread() {}

#[cfg(all(not(test), unix))]
pub fn shipped_unix() {}

#[cfg(feature = "test")]
pub fn feature_named_so() {}

#[cfg_attr(test, inline)]
pub fn attr_only() {}

#[cfg(not(test))]
pub mod shipped_mod {
    pub fn inner() {}
}
`,
        marked: ["both", "both_mod", "both_mod::inner", "spread"],
        plain: ["shipped", "either", "shipped_unix", "feature_named_so", "attr_only", "shipped_mod", "shipped_mod::inner"],
      },
      {
        file: "src/lookalikes.rs",
        text: `// #[cfg(test)]
pub fn line_comment() {}

/// #[test]
pub fn doc_comment() {}

/* #[cfg(test)]
mod nothing { */
pub fn block_comment() {}

pub const TEXT: &str = "#[test]";
pub fn after_string() {}

pub const RAW: &str = r##"
#[cfg(test)]
mod fake {
"##;
pub fn after_raw() {}

pub const BRACE: char = '{';

#[cfg(test)]
mod checks {
    const CLOSE: &str = "}";
    // }
    fn past_the_braces() {}
}

pub fn after_checks() {}
`,
        marked: ["checks", "checks::CLOSE", "checks::past_the_braces"],
        plain: ["line_comment", "doc_comment", "block_comment", "TEXT", "after_string", "RAW", "after_raw", "BRACE", "after_checks"],
      },
    ],
  },
  typescript: {
    dir: "ts",
    setup: { "tsconfig.json": '{"compilerOptions":{"strict":true,"jsx":"preserve"},"include":["**/*"]}' },
    cases: [
      ...["test/util.ts", "tests/util.ts", "spec/util.ts", "specs/util.ts", "src/__tests__/deep/util.ts", "src/slot.test.ts", "src/slot.spec.ts", "src/view.test.tsx"].map(
        whole(TS_ONE_NAMES, TS_ONE),
      ),
      ...["src/slot.ts", "src/latest.ts", "src/testing/util.ts", "src/contest/util.ts", "src/testUtils.ts", "src/inspect.ts"].map(none(TS_ONE_NAMES, TS_ONE)),
      {
        file: "src/index.ts",
        text: 'export { helper } from "./slot.test";\nexport * as all from "./slot.test";\n// #[test]\nexport const text = "[Fact] #[cfg(test)]";\nexport function test_named_so() {}\n',
        marked: [],
        plain: ["{ helper }", "all", "text", "test_named_so"],
      },
    ],
  },
  javascript: {
    dir: "js",
    setup: { "package.json": '{"name":"marks","type":"module"}' },
    cases: [
      ...["test/util.js", "src/__tests__/util.js", "src/slot.test.js", "src/slot.spec.js"].map(whole(JS_ONE_NAMES, JS_ONE)),
      ...["src/slot.js", "src/latest.js", "src/aspect/util.js"].map(none(JS_ONE_NAMES, JS_ONE)),
    ],
  },
  python: {
    dir: "py",
    setup: {},
    cases: [
      ...["test/util.py", "tests/deep/util.py", "app/test_slot.py", "app/slot_test.py", "app/conftest.py"].map(whole(PY_ONE_NAMES, PY_ONE)),
      ...["app/slot.py", "app/latest.py", "app/testing/util.py", "app/contest_slot.py"].map(none(PY_ONE_NAMES, PY_ONE)),
      {
        file: "app/ordinary.py",
        text: 'TEXT = "#[test]"\n\n\n# def test_no(): pass\ndef test_x():\n    return 1\n\n\nclass TestSlot:\n    def test_read(self):\n        return 1\n',
        marked: [],
        plain: ["TEXT", "test_x", "TestSlot", "TestSlot.test_read"],
      },
    ],
  },
  go: {
    dir: "go",
    setup: { "go.mod": "module marks\n\ngo 1.21\n" },
    cases: [
      whole(GO_ONE_NAMES, GO_ONE)("one/slot_test.go"),
      ...["two/slot.go", "tests/util.go", "test/util.go", "three/test_slot.go", "four/latest.go"].map(none(GO_ONE_NAMES, GO_ONE)),
      { file: "five/named.go", text: "package named\n\nfunc TestSlot() {}\n\nfunc BenchmarkSlot() {}\n", marked: [], plain: ["TestSlot", "BenchmarkSlot"] },
    ],
  },
  csharp: {
    dir: "cs",
    setup: { "Marks.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n' },
    cases: [
      ...["Acme.Tests/Util.cs", "Acme.Test/Util.cs", "Specs/Deep/Util.cs", "Acme.Spec/Util.cs", "Acme/SlotTests.cs", "Acme/SlotTest.cs", "Acme/SlotSpecs.cs", "Acme/SlotSpec.cs"].map(
        whole(CS_ONE_NAMES, CS_ONE),
      ),
      ...["Acme/Slot.cs", "Acme/Latest.cs", "Acme/TestHelper.cs", "Acme.Testing/Util.cs"].map(none(CS_ONE_NAMES, CS_ONE)),
      {
        file: "Acme/Attributes.cs",
        text: `namespace Acme;

public class Holder
{
    public int Id;

    [Fact]
    public void Facts() { }

    public void Between() { }

    [Theory]
    [InlineData(1)]
    public void Theories(int n) { }

    [Test]
    public void Tests() { }

    [TestMethod]
    public void Methods() { }

    [Obsolete]
    [Fact(Skip = "later")]
    public void Skipped()
    {
    }

    [Obsolete]
    public void TestNamedSo() { }

    // [Fact]
    public void Commented() { }

    public string Text = "[Fact]";
    public void AfterText() { }

    [Factory]
    public void Made() { }
}
`,
        marked: ["Holder.Facts", "Holder.Theories", "Holder.Tests", "Holder.Methods", "Holder.Skipped"],
        plain: ["Holder", "Holder.Id", "Holder.Between", "Holder.TestNamedSo", "Holder.Commented", "Holder.Text", "Holder.AfterText", "Holder.Made"],
      },
      {
        file: "Acme/Classes.cs",
        text: `namespace Acme;

public class Before
{
    public void Run() { }
}

[TestClass]
public class Ms
{
    public int Id;
    public void Helper() { }
    public class Nested
    {
        public void Deep() { }
    }
}

[TestFixture]
public class Nu
{
    public void Helper() { }
}

// [TestClass]
public class After
{
    public void Run() { }
}
`,
        marked: ["Ms.Id", "Ms.Helper", "Ms.Nested", "Ms.Nested.Deep", "Nu.Helper"],
        open: ["Ms", "Nu"],
        plain: ["Before", "Before.Run", "After", "After.Run"],
      },
    ],
  },
};

// A second workspace whose own path is full of test folders: only what is below --root counts.
const UNDER_TESTS = [
  none(RUST_ONE_NAMES, RUST_ONE)("src/slot.rs"),
  whole(RUST_ONE_NAMES, RUST_ONE)("tests/it.rs"),
  none(TS_ONE_NAMES, TS_ONE)("src/slot.ts"),
  whole(TS_ONE_NAMES, TS_ONE)("tests/util.ts"),
  none(PY_ONE_NAMES, PY_ONE)("src/slot.py"),
  whole(PY_ONE_NAMES, PY_ONE)("tests/util.py"),
  none(CS_ONE_NAMES, CS_ONE)("Acme/Slot.cs"),
  whole(CS_ONE_NAMES, CS_ONE)("Acme.Tests/Util.cs"),
];
const LANG_OF = { ".rs": "rust", ".ts": "typescript", ".py": "python", ".cs": "csharp" };

// ---------------------------------------------------------------------------

const mainRoot = path.join(base, "ws");
const underRoot = path.join(base, "Acme.Tests", "tests", "ws");

function write(root, file, text) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

function cli(root, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args, "--root", root], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], timeout: 90000 });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Outline a folder or files into Map(relative path -> { symbols } or { error }). */
async function outline(root, targets, flags) {
  const { stdout, stderr } = await cli(root, ["outline", ...targets, "--all", "--json", ...flags]);
  let reply;
  try {
    reply = JSON.parse(stdout);
  } catch {
    assert.fail(`no JSON from outline: ${stdout.slice(0, 500)}${stderr}`);
  }
  if (!reply.result) return { error: reply.error };
  const items = reply.result.batch ? reply.result.results : [{ ok: true, file: reply.result.file, result: reply.result }];
  const files = new Map();
  for (const item of items) {
    const rel = path.relative(root, path.resolve(root, item.file)).split(path.sep).join("/");
    files.set(rel, item.ok ? { symbols: item.result.symbols, truncated: item.result.truncated } : { error: item.error });
  }
  return { files, error: reply.error };
}

const flatten = (symbols) => symbols.flatMap((s) => [s, ...flatten(s.children ?? [])]);
const names = (symbols) => symbols.map((s) => s.qualifiedName).sort();

function check(entry, { file, marked, plain, open = [] }) {
  assert.ok(entry, `${file} is not in the reply`);
  assert.equal(entry.error, undefined, `${file}: ${JSON.stringify(entry.error)}`);
  assert.equal(entry.truncated, false, file);
  const all = flatten(entry.symbols);
  // First that the outline is the one the table was written for, then the marks.
  assert.deepEqual(names(all), [...marked, ...plain, ...open].sort(), `${file}: fixture drift, not a wrong mark`);
  assert.deepEqual(all.filter((s) => "isTest" in s && s.isTest !== true).map((s) => [s.qualifiedName, s.isTest]), [], `${file}: isTest is true or absent`);
  assert.deepEqual(names(all.filter((s) => s.isTest === true && !open.includes(s.qualifiedName))), [...marked].sort(), `${file}: marked symbols`);
}

/** Why a language cannot run here. TypeScript, JavaScript and Python servers come with npm install, so they never skip. */
function missing(lang, outcome) {
  if (!["rust", "go", "csharp"].includes(lang)) return undefined;
  if (lang === "csharp" && !dotnet) return "csharp: no dotnet runtime installed";
  const errors = [...[...(outcome.files?.values() ?? [])].map((f) => f.error), outcome.error];
  const gone = errors.find((e) => e?.code === "toolchain-missing");
  return gone && `${lang}: ${gone.message}`;
}

const FULL = ["--depth", "6", "--comments"];

test("outline --comments marks test code", { skip: skipCli, timeout: 170000 }, async (t) => {
  for (const root of [mainRoot, underRoot]) {
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(root, "node_modules"), "junction");
  }
  for (const { dir, setup, cases } of Object.values(LANGS)) {
    for (const [file, text] of Object.entries(setup)) write(mainRoot, `${dir}/${file}`, text);
    for (const c of cases) write(mainRoot, `${dir}/${c.file}`, c.text);
  }
  for (const lang of ["rust", "typescript", "csharp"]) for (const [file, text] of Object.entries(LANGS[lang].setup)) write(underRoot, file, text);
  for (const c of UNDER_TESTS) write(underRoot, c.file, c.text);

  await t.test("fixtures sit outside any test folder", () => {
    assert.doesNotMatch(path.relative(path.parse(mainRoot).root, mainRoot), /test|spec/i);
  });

  // Both daemons and all servers start at once; the tests below wait on these.
  const under = outline(underRoot, UNDER_TESTS.map((c) => c.file), FULL);
  const full = Object.fromEntries(Object.entries(LANGS).map(([lang, { dir }]) => [lang, outline(mainRoot, [dir], FULL)]));
  await Promise.allSettled([under, ...Object.values(full)]);

  for (const [lang, { dir, cases }] of Object.entries(LANGS)) {
    await t.test(lang, async (t) => {
      const outcome = await full[lang];
      const why = missing(lang, outcome);
      if (why) return t.skip(why);
      assert.equal(outcome.error, undefined);
      for (const c of cases) {
        await t.test(`${lang}: ${c.file} (${c.marked.length} marked, ${c.plain.length} not)`, () => {
          check(outcome.files.get(`${dir}/${c.file}`), c);
        });
      }
      await t.test(`${lang}: without --comments, isTest is nowhere`, async () => {
        const json = await cli(mainRoot, ["outline", dir, "--all", "--depth", "6", "--budget", "0", "--json"]);
        const text = await cli(mainRoot, ["outline", dir, "--all", "--depth", "6", "--budget", "0"]);
        for (const out of [json, text]) {
          assert.equal(out.code, 0, out.stdout + out.stderr);
          assert.match(out.stdout, /Slot/);
          assert.doesNotMatch(out.stdout, /isTest/);
        }
      });
    });
  }

  await t.test("a workspace under Acme.Tests/tests counts only its own folders", async (t) => {
    const outcome = await under;
    assert.equal(outcome.error, undefined);
    for (const c of UNDER_TESTS) {
      await t.test(`under tests: ${c.file} (${c.marked.length} marked, ${c.plain.length} not)`, (t) => {
        const entry = outcome.files.get(c.file);
        const why = missing(LANG_OF[path.extname(c.file)], { files: new Map([[c.file, entry ?? {}]]) });
        if (why) return t.skip(why);
        check(entry, c);
      });
    }
  });
});

test.after(() => {
  for (const root of [mainRoot, underRoot]) {
    if (fs.existsSync(BIN) && fs.existsSync(root)) spawnSync(process.execPath, [BIN, "stop", "--root", root], { env, timeout: 15000 });
  }
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(runtimeDir, { recursive: true, force: true });
});
