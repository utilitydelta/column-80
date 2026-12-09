"use strict";

// Adversarial review proof tests for session-v84 Phase 3 (offline invariant,
// NuGet restore-health inspection, and unrestored-project warning propagation).
//
// Run: SKIP_LIVE=1 node --test test/c80-v84-p3-adv.test.cjs

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const REPO_ROOT = fs.realpathSync(path.resolve(__dirname, ".."));
const C80_BIN = path.join(REPO_ROOT, "dist", "c80.cjs");

function probeDotnetSdk() {
  const res = spawnSync("dotnet", ["--version"], { encoding: "utf8", timeout: 15000 });
  if (res.error || res.status !== 0) return null;
  const raw = (res.stdout || "").trim().split(/\r?\n/)[0]?.trim() || "";
  const m = raw.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  const major = Number(m[1]);
  return { raw, major, tfm: `net${major}.0` };
}

function hasFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function probeHostRoslyn() {
  if (hasFile(process.env.C80_ROSLYN_BIN)) return process.env.C80_ROSLYN_BIN;
  if (hasFile(process.env.C80_ROSLYN_DLL)) return process.env.C80_ROSLYN_DLL;
  const exeName = process.platform === "win32" ? "roslyn-language-server.exe" : "roslyn-language-server";
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (dir && hasFile(path.join(dir, exeName))) return path.join(dir, exeName);
  }
  const homeTool = path.join(os.homedir(), ".dotnet", "tools", exeName);
  if (hasFile(homeTool)) return homeTool;
  const nativeName =
    process.platform === "win32"
      ? "Microsoft.CodeAnalysis.LanguageServer.exe"
      : "Microsoft.CodeAnalysis.LanguageServer";
  for (const parent of [".vscode", ".vscode-server", ".cursor", ".antigravity"]) {
    const extDir = path.join(os.homedir(), parent, "extensions");
    let entries;
    try {
      entries = fs.readdirSync(extDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("ms-dotnettools.csharp-")) continue;
      const bin = path.join(extDir, entry, ".roslyn", nativeName);
      if (hasFile(bin)) return bin;
      const dll = path.join(extDir, entry, ".roslyn", "Microsoft.CodeAnalysis.LanguageServer.dll");
      if (hasFile(dll)) return dll;
    }
  }
  return null;
}

function findCachedNugetPackage() {
  const cache = process.env.NUGET_PACKAGES || path.join(os.homedir(), ".nuget", "packages");
  const preferred = ["diffplex", "newtonsoft.json", "csvhelper", "xunit.abstractions"];
  for (const id of preferred) {
    const pkgDir = path.join(cache, id);
    try {
      const versions = fs
        .readdirSync(pkgDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      if (versions.length > 0) {
        const displayId =
          id === "diffplex"
            ? "DiffPlex"
            : id === "newtonsoft.json"
              ? "Newtonsoft.Json"
              : id === "csvhelper"
                ? "CsvHelper"
                : "xunit.abstractions";
        return { cache, id: displayId, version: versions[0] };
      }
    } catch {
      // try next package
    }
  }
  return null;
}

const HOST_DOTNET = probeDotnetSdk();
const HOST_ROSLYN = probeHostRoslyn();

function requireHost(t) {
  if (!HOST_DOTNET) {
    t.skip("dotnet SDK is not installed on this host");
    return false;
  }
  if (!HOST_ROSLYN) {
    t.skip("Roslyn language server is not installed on this host");
    return false;
  }
  return true;
}

function listCsLspLogDirs() {
  const tmp = os.tmpdir();
  try {
    return fs
      .readdirSync(tmp)
      .filter((name) => name.startsWith("cs-lsp-log-"))
      .map((name) => path.join(tmp, name));
  } catch {
    return [];
  }
}

const BASELINE_LOGS = new Set(listCsLspLogDirs());
const tempDirs = [];
const activeDaemons = new Set();

function mkTmp(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function mkRuntimeDir() {
  const dir = mkTmp("c80a-");
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeFile(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runC80(args, { cwd, runtimeDir, envExtra = {}, timeoutMs = 90000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [C80_BIN, ...args], {
      cwd,
      env: {
        ...process.env,
        C80_RUNTIME_DIR: runtimeDir,
        C80_IDLE_MS: "600000",
        ...envExtra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`c80 ${args.join(" ")} timed out after ${timeoutMs}ms\n${stdout}\n${stderr}`));
        return;
      }
      let json = null;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        // non-JSON or malformed
      }
      resolve({ status, stdout, stderr, json });
    });
  });
}

async function withMockNugetServer(fn) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method, url: req.url });
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const nugetConfigXml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<configuration>",
    "  <packageSources>",
    "    <clear />",
    `    <add key="localprobe" value="http://127.0.0.1:${port}/v3/index.json" allowInsecureConnections="true" />`,
    "  </packageSources>",
    "</configuration>",
    "",
  ].join("\n");
  try {
    return await fn({ port, hits, nugetConfigXml });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withDaemon(repoRoot, fn, envExtra = {}) {
  const runtimeDir = mkRuntimeDir();
  const token = { repoRoot, runtimeDir, envExtra };
  activeDaemons.add(token);
  try {
    return await fn({ runtimeDir, envExtra });
  } finally {
    activeDaemons.delete(token);
    await runC80(["stop", "--root", repoRoot, "--json"], {
      cwd: repoRoot,
      runtimeDir,
      envExtra,
      timeoutMs: 30000,
    }).catch(() => {});
  }
}

test.after(async () => {
  for (const token of [...activeDaemons]) {
    await runC80(["stop", "--root", token.repoRoot, "--json"], {
      cwd: token.repoRoot,
      runtimeDir: token.runtimeDir,
      envExtra: token.envExtra,
      timeoutMs: 15000,
    }).catch(() => {});
  }
  await sleep(100);
  for (const logDir of listCsLspLogDirs()) {
    if (!BASELINE_LOGS.has(logDir)) {
      try {
        fs.rmSync(logDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

// ---------------------------------------------------------------------------
// P3-F1: Offline invariant & unrestored detection bypass via implicit props,
//        Central Package Management, PackageDownload, and non-local TFMs.
// ---------------------------------------------------------------------------

test("P3-F1a: Directory.Build.props <PackageReference> must make zero outbound HTTP requests and surface roslyn-unrestored-project", async (t) => {
  if (!requireHost(t)) return;

  await withMockNugetServer(async ({ hits, nugetConfigXml }) => {
    const ws = mkTmp("c80-p3f1a-");
    const emptyCache = mkTmp("c80-p3f1a-cache-");

    // Ancestor Directory.Build.props declares <PackageReference>; App.csproj itself does not.
    writeFile(path.join(ws, "NuGet.Config"), nugetConfigXml);
    writeFile(
      path.join(ws, "Directory.Build.props"),
      [
        "<Project>",
        "  <ItemGroup>",
        '    <PackageReference Include="Probe.DirProps.FakePkg" Version="9.9.9" />',
        "  </ItemGroup>",
        "</Project>",
        "",
      ].join("\n")
    );
    writeFile(
      path.join(ws, "App", "App.csproj"),
      [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        `    <TargetFramework>${HOST_DOTNET.tfm}</TargetFramework>`,
        "  </PropertyGroup>",
        "</Project>",
        "",
      ].join("\n")
    );
    writeFile(
      path.join(ws, "App", "Foo.cs"),
      [
        "namespace Demo;",
        "public sealed class Foo",
        "{",
        "    public int Bar() => 42;",
        "}",
        "",
      ].join("\n")
    );

    await withDaemon(
      ws,
      async ({ runtimeDir, envExtra }) => {
        const shapeRes = await runC80(
          ["shape", "Foo", "--file", "App/Foo.cs", "--wait-ready", "60000", "--json"],
          { cwd: ws, runtimeDir, envExtra }
        );
        // Allow any async Roslyn background restore to fire if auto-restore was not disabled.
        await sleep(2500);
        const callersRes = await runC80(["callers", "App/Foo.cs::Foo.Bar", "--json"], {
          cwd: ws,
          runtimeDir,
          envExtra,
        });

        assert.deepStrictEqual(
          hits,
          [],
          `offline invariant violated: c80 triggered ${hits.length} outbound HTTP NuGet request(s): ${JSON.stringify(hits)}`
        );
        assert.ok(
          (shapeRes.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
          `shape meta.warnings must flag unrestored Directory.Build.props PackageReference; got ${JSON.stringify(shapeRes.json?.meta?.warnings)}`
        );
        assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
        assert.ok(
          (callersRes.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
          `callers meta.warnings must flag unrestored project; got ${JSON.stringify(callersRes.json?.meta?.warnings)}`
        );
        assert.match(
          String(callersRes.json?.result?.unverifiedReason || ""),
          /roslyn-unrestored-project/i,
          `0-caller result must report roslyn-unrestored-project; got ${JSON.stringify(callersRes.json?.result)}`
        );
      },
      { NUGET_PACKAGES: emptyCache }
    );
  });
});

test("P3-F1b: Directory.Packages.props <GlobalPackageReference> (CPM) must make zero outbound HTTP requests and surface roslyn-unrestored-project", async (t) => {
  if (!requireHost(t)) return;

  await withMockNugetServer(async ({ hits, nugetConfigXml }) => {
    const ws = mkTmp("c80-p3f1b-");
    const emptyCache = mkTmp("c80-p3f1b-cache-");

    writeFile(path.join(ws, "NuGet.Config"), nugetConfigXml);
    writeFile(
      path.join(ws, "Directory.Packages.props"),
      [
        "<Project>",
        "  <PropertyGroup>",
        "    <ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally>",
        "  </PropertyGroup>",
        "  <ItemGroup>",
        '    <GlobalPackageReference Include="Probe.GlobalCpm.FakePkg" Version="1.0.0" />',
        "  </ItemGroup>",
        "</Project>",
        "",
      ].join("\n")
    );
    writeFile(
      path.join(ws, "CpmApp.csproj"),
      [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        `    <TargetFramework>${HOST_DOTNET.tfm}</TargetFramework>`,
        "  </PropertyGroup>",
        "</Project>",
        "",
      ].join("\n")
    );
    writeFile(
      path.join(ws, "Foo.cs"),
      ["namespace Demo;", "public sealed class Foo { public int Bar() => 1; }", ""].join("\n")
    );

    await withDaemon(
      ws,
      async ({ runtimeDir, envExtra }) => {
        const shapeRes = await runC80(
          ["shape", "Foo", "--file", "Foo.cs", "--wait-ready", "60000", "--json"],
          { cwd: ws, runtimeDir, envExtra }
        );
        await sleep(2500);
        const callersRes = await runC80(["callers", "Foo.cs::Foo.Bar", "--json"], {
          cwd: ws,
          runtimeDir,
          envExtra,
        });

        assert.deepStrictEqual(
          hits,
          [],
          `offline invariant violated for CPM GlobalPackageReference: ${JSON.stringify(hits)}`
        );
        assert.ok(
          (shapeRes.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
          `shape meta.warnings must flag unrestored GlobalPackageReference; got ${JSON.stringify(shapeRes.json?.meta?.warnings)}`
        );
        assert.match(
          String(callersRes.json?.result?.unverifiedReason || ""),
          /roslyn-unrestored-project/i,
          `0-caller result must report roslyn-unrestored-project; got ${JSON.stringify(callersRes.json?.result)}`
        );
      },
      { NUGET_PACKAGES: emptyCache }
    );
  });
});

test("P3-F1c: Directory.Build.targets <PackageReference> and .csproj <PackageDownload> must make zero outbound HTTP requests", async (t) => {
  if (!requireHost(t)) return;

  for (const variant of ["targets", "packageDownload"]) {
    await withMockNugetServer(async ({ hits, nugetConfigXml }) => {
      const ws = mkTmp(`c80-p3f1c-${variant}-`);
      const emptyCache = mkTmp(`c80-p3f1c-cache-`);
      writeFile(path.join(ws, "NuGet.Config"), nugetConfigXml);

      if (variant === "targets") {
        writeFile(
          path.join(ws, "Directory.Build.targets"),
          '<Project><ItemGroup><PackageReference Include="Probe.Targets.FakePkg" Version="1.0.0" /></ItemGroup></Project>\n'
        );
        writeFile(
          path.join(ws, "App.csproj"),
          `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup></Project>\n`
        );
      } else {
        writeFile(
          path.join(ws, "App.csproj"),
          `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup><ItemGroup><PackageDownload Include="Probe.Download.FakePkg" Version="[1.0.0]" /></ItemGroup></Project>\n`
        );
      }
      writeFile(
        path.join(ws, "Foo.cs"),
        ["namespace Demo;", "public sealed class Foo { public int Bar() => 1; }", ""].join("\n")
      );

      await withDaemon(
        ws,
        async ({ runtimeDir, envExtra }) => {
          const shapeRes = await runC80(
            ["shape", "Foo", "--file", "Foo.cs", "--wait-ready", "60000", "--json"],
            { cwd: ws, runtimeDir, envExtra }
          );
          await sleep(2500);
          assert.deepStrictEqual(
            hits,
            [],
            `offline invariant violated (${variant}): c80 made outbound HTTP request(s): ${JSON.stringify(hits)}`
          );
          assert.ok(
            (shapeRes.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
            `${variant}: expected roslyn-unrestored-project in meta.warnings; got ${JSON.stringify(shapeRes.json?.meta?.warnings)}`
          );
        },
        { NUGET_PACKAGES: emptyCache }
      );
    });
  }
});

test("P3-F1d: zero-NuGet .csproj targeting a non-local TFM (net7.0) must make zero outbound HTTP requests", async (t) => {
  if (!requireHost(t)) return;

  await withMockNugetServer(async ({ hits, nugetConfigXml }) => {
    const ws = mkTmp("c80-p3f1d-");
    const emptyCache = mkTmp("c80-p3f1d-cache-");

    writeFile(path.join(ws, "NuGet.Config"), nugetConfigXml);
    writeFile(
      path.join(ws, "LegacyZero.csproj"),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net7.0</TargetFramework></PropertyGroup></Project>\n'
    );
    writeFile(
      path.join(ws, "Foo.cs"),
      ["namespace Demo;", "public sealed class Foo { public int Bar() => 1; }", ""].join("\n")
    );

    await withDaemon(
      ws,
      async ({ runtimeDir, envExtra }) => {
        await runC80(["shape", "Foo", "--file", "Foo.cs", "--wait-ready", "60000", "--json"], {
          cwd: ws,
          runtimeDir,
          envExtra,
        });
        await sleep(2500);
        assert.deepStrictEqual(
          hits,
          [],
          `offline invariant violated: zero-NuGet net7.0 project triggered ${hits.length} outbound HTTP NuGet request(s): ${JSON.stringify(hits)}`
        );
      },
      { NUGET_PACKAGES: emptyCache }
    );
  });
});

// ---------------------------------------------------------------------------
// P3-F2: Single-symbol `c80 shape` refusal and `c80 verify --remediate` drop
//        `meta.warnings` when `obj/project.assets.json` is failed or missing.
// ---------------------------------------------------------------------------

test("P3-F2a: single-symbol c80 shape refusal on pre-existing failed obj/project.assets.json must still include roslyn-unrestored-project in meta.warnings", async (t) => {
  if (!requireHost(t)) return;

  const ws = mkTmp("c80-p3f2a-");
  const emptyCache = mkTmp("c80-p3f2a-cache-");

  writeFile(
    path.join(ws, "NuGet.Config"),
    "<configuration><packageSources><clear /></packageSources></configuration>\n"
  );
  writeFile(
    path.join(ws, "FailedAssets.csproj"),
    [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup>`,
      '  <ItemGroup><PackageReference Include="TotallyFake.Pkg.9999" Version="1.0.0" /></ItemGroup>',
      "</Project>",
      "",
    ].join("\n")
  );
  writeFile(
    path.join(ws, "Foo.cs"),
    [
      "namespace Demo;",
      "public sealed class Helper { public int RealMethod() => 1; }",
      "public sealed class Foo { public int Bar(Helper h) => h.RealMethod(); }",
      "",
    ].join("\n")
  );

  // Create a genuine real failed obj/project.assets.json (NU1101) BEFORE c80 starts.
  const restore = spawnSync("dotnet", ["restore", "FailedAssets.csproj"], {
    cwd: ws,
    env: { ...process.env, NUGET_PACKAGES: emptyCache },
    encoding: "utf8",
  });
  assert.notStrictEqual(restore.status, 0, "offline restore of fake package must fail");
  assert.ok(fs.existsSync(path.join(ws, "obj", "project.assets.json")));

  await withDaemon(
    ws,
    async ({ runtimeDir, envExtra }) => {
      const single = await runC80(
        ["shape", "Helper", "--file", "Foo.cs", "--wait-ready", "60000", "--json"],
        { cwd: ws, runtimeDir, envExtra }
      );
      const batch = await runC80(["shape", "Helper", "Foo", "--file", "Foo.cs", "--json"], {
        cwd: ws,
        runtimeDir,
        envExtra,
      });

      // Batch already includes the warning; single-symbol shape drops it on refusal.
      assert.ok(
        (batch.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
        `batch shape baseline warning missing: ${JSON.stringify(batch.json?.meta?.warnings)}`
      );
      assert.ok(
        (single.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
        `single-symbol shape (status=${single.status}, error=${JSON.stringify(single.json?.error)}) must include roslyn-unrestored-project in meta.warnings; got ${JSON.stringify(single.json?.meta?.warnings)}`
      );
    },
    { NUGET_PACKAGES: emptyCache }
  );
});

test("P3-F2b: c80 verify --remediate on unrestored NuGet project (failed or missing obj/project.assets.json) must surface roslyn-unrestored-project in meta.warnings", async (t) => {
  if (!requireHost(t)) return;

  for (const mode of ["failed-assets", "missing-assets"]) {
    const ws = mkTmp(`c80-p3f2b-${mode}-`);
    const emptyCache = mkTmp(`c80-p3f2b-cache-`);

    writeFile(
      path.join(ws, "NuGet.Config"),
      "<configuration><packageSources><clear /></packageSources></configuration>\n"
    );
    writeFile(
      path.join(ws, "Unrestored.csproj"),
      [
        '<Project Sdk="Microsoft.NET.Sdk">',
        `  <PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup>`,
        '  <ItemGroup><PackageReference Include="TotallyFake.Pkg.9999" Version="1.0.0" /></ItemGroup>',
        "</Project>",
        "",
      ].join("\n")
    );
    writeFile(
      path.join(ws, "Foo.cs"),
      [
        "namespace Demo;",
        "public sealed class Helper { public int RealMethod() => 1; }",
        "public sealed class Foo { public int Bar(Helper h) => h.MissingMethod(); }",
        "",
      ].join("\n")
    );

    if (mode === "failed-assets") {
      spawnSync("dotnet", ["restore", "Unrestored.csproj"], {
        cwd: ws,
        env: { ...process.env, NUGET_PACKAGES: emptyCache },
        encoding: "utf8",
      });
      assert.ok(fs.existsSync(path.join(ws, "obj", "project.assets.json")));
    }

    await withDaemon(
      ws,
      async ({ runtimeDir, envExtra }) => {
        const res = await runC80(["verify", "Foo.cs", "--remediate", "--json"], {
          cwd: ws,
          runtimeDir,
          envExtra,
        });
        assert.ok(
          (res.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
          `verify --remediate (${mode}) must surface roslyn-unrestored-project in meta.warnings; got ${JSON.stringify(res.json)}`
        );
      },
      { NUGET_PACKAGES: emptyCache }
    );
  }
});

// ---------------------------------------------------------------------------
// P3-F3: Stale obj/project.assets.json after adding <PackageReference>
//        without re-running `dotnet restore` bypasses restore-health checks.
// ---------------------------------------------------------------------------

test("P3-F3a: adding <PackageReference> to a previously restored zero-NuGet project without re-restoring must surface roslyn-unrestored-project", async (t) => {
  if (!requireHost(t)) return;

  const ws = mkTmp("c80-p3f3a-");
  const csproj = path.join(ws, "Stale.csproj");
  writeFile(
    csproj,
    `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup></Project>\n`
  );
  writeFile(
    path.join(ws, "Foo.cs"),
    ["namespace Demo;", "public sealed class Foo { public int Bar() => 1; }", ""].join("\n")
  );

  // Restore while zero-NuGet -> produces a valid obj/project.assets.json with libraries: {}.
  const nugetCache = process.env.NUGET_PACKAGES || path.join(os.homedir(), ".nuget", "packages");
  const rr = spawnSync("dotnet", ["restore", "Stale.csproj", "--source", nugetCache], {
    cwd: ws,
    encoding: "utf8",
  });
  assert.strictEqual(rr.status, 0, `initial zero-NuGet restore failed: ${rr.stderr}`);
  assert.ok(fs.existsSync(path.join(ws, "obj", "project.assets.json")));

  // Now add a brand-new unconditional <PackageReference> WITHOUT re-running restore.
  writeFile(
    csproj,
    [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup>`,
      '  <ItemGroup><PackageReference Include="TotallyFake.AddedLater" Version="1.0.0" /></ItemGroup>',
      "</Project>",
      "",
    ].join("\n")
  );
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(csproj, future, future);

  await withDaemon(ws, async ({ runtimeDir }) => {
    const shapeRes = await runC80(
      ["shape", "Foo", "--file", "Foo.cs", "--wait-ready", "60000", "--json"],
      { cwd: ws, runtimeDir }
    );
    const callersRes = await runC80(["callers", "Foo.cs::Foo.Bar", "--json"], {
      cwd: ws,
      runtimeDir,
    });

    assert.ok(
      (shapeRes.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
      `stale assets after adding PackageReference must emit roslyn-unrestored-project in shape warnings; got ${JSON.stringify(shapeRes.json?.meta?.warnings)}`
    );
    assert.match(
      String(callersRes.json?.result?.unverifiedReason || ""),
      /roslyn-unrestored-project/i,
      `0-caller query on stale assets must report roslyn-unrestored-project; got ${JSON.stringify(callersRes.json?.result)}`
    );
  });
});

test("P3-F3b: adding a second <PackageReference> to an already-restored NuGet project without re-restoring must surface roslyn-unrestored-project", async (t) => {
  if (!requireHost(t)) return;
  const cached = findCachedNugetPackage();
  if (!cached) return t.skip("no locally cached NuGet package found under ~/.nuget/packages");

  const ws = mkTmp("c80-p3f3b-");
  const csproj = path.join(ws, "App.csproj");
  writeFile(
    csproj,
    [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup>`,
      `  <ItemGroup><PackageReference Include="${cached.id}" Version="${cached.version}" /></ItemGroup>`,
      "</Project>",
      "",
    ].join("\n")
  );
  writeFile(
    path.join(ws, "Foo.cs"),
    ["namespace Demo;", "public sealed class Foo { public int Bar() => 1; }", ""].join("\n")
  );

  const rr = spawnSync("dotnet", ["restore", "App.csproj", "--source", cached.cache], {
    cwd: ws,
    encoding: "utf8",
  });
  assert.strictEqual(rr.status, 0, `initial offline restore failed: ${rr.stderr}`);

  // Add a second unconditional PackageReference without running dotnet restore.
  writeFile(
    csproj,
    [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup>`,
      "  <ItemGroup>",
      `    <PackageReference Include="${cached.id}" Version="${cached.version}" />`,
      '    <PackageReference Include="TotallyMissing.SecondPkg" Version="1.0.0" />',
      "  </ItemGroup>",
      "</Project>",
      "",
    ].join("\n")
  );
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(csproj, future, future);

  await withDaemon(ws, async ({ runtimeDir }) => {
    const shapeRes = await runC80(
      ["shape", "Foo", "--file", "Foo.cs", "--wait-ready", "60000", "--json"],
      { cwd: ws, runtimeDir }
    );
    const callersRes = await runC80(["callers", "Foo.cs::Foo.Bar", "--json"], {
      cwd: ws,
      runtimeDir,
    });

    assert.ok(
      (shapeRes.json?.meta?.warnings || []).some((w) => /roslyn-unrestored-project/i.test(w)),
      `stale assets after adding second PackageReference must emit roslyn-unrestored-project; got ${JSON.stringify(shapeRes.json?.meta?.warnings)}`
    );
    assert.match(
      String(callersRes.json?.result?.unverifiedReason || ""),
      /roslyn-unrestored-project/i,
      `0-caller query must report roslyn-unrestored-project; got ${JSON.stringify(callersRes.json?.result)}`
    );
  });
});

test("P3-F3c (guard): legitimately restored NuGet + false-conditional PackageReference stays clean with zero false warnings", async (t) => {
  if (!requireHost(t)) return;
  const cached = findCachedNugetPackage();
  if (!cached) return t.skip("no locally cached NuGet package found under ~/.nuget/packages");

  const ws = mkTmp("c80-p3f3c-");
  writeFile(
    path.join(ws, "Healthy.csproj"),
    [
      '<Project Sdk="Microsoft.NET.Sdk">',
      `  <PropertyGroup><TargetFramework>${HOST_DOTNET.tfm}</TargetFramework></PropertyGroup>`,
      "  <ItemGroup>",
      `    <PackageReference Include="${cached.id}" Version="${cached.version}" />`,
      '    <PackageReference Include="Inactive.Conditional.Pkg" Version="1.0.0" Condition="false" />',
      "  </ItemGroup>",
      "</Project>",
      "",
    ].join("\n")
  );
  writeFile(
    path.join(ws, "Foo.cs"),
    ["namespace Demo;", "public sealed class Foo { public int Bar() => 1; }", ""].join("\n")
  );

  const rr = spawnSync("dotnet", ["restore", "Healthy.csproj", "--source", cached.cache], {
    cwd: ws,
    encoding: "utf8",
  });
  assert.strictEqual(rr.status, 0, `healthy offline restore failed: ${rr.stderr}`);

  await withDaemon(ws, async ({ runtimeDir }) => {
    const shapeRes = await runC80(
      ["shape", "Foo", "--file", "Foo.cs", "--wait-ready", "60000", "--json"],
      { cwd: ws, runtimeDir }
    );
    const callersRes = await runC80(["callers", "Foo.cs::Foo.Bar", "--json"], {
      cwd: ws,
      runtimeDir,
    });

    assert.strictEqual(shapeRes.status, 0, `${shapeRes.stdout}\n${shapeRes.stderr}`);
    assert.deepStrictEqual(shapeRes.json?.meta?.warnings, []);
    assert.strictEqual(callersRes.status, 0, `${callersRes.stdout}\n${callersRes.stderr}`);
    assert.deepStrictEqual(callersRes.json?.meta?.warnings, []);
    assert.match(String(callersRes.json?.result?.unverifiedReason || ""), /roslyn-unverified-warm/i);
  });
});
