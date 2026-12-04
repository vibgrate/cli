/**
 * F# SDK projects (.fsproj) are MSBuild projects: target framework, NuGet
 * PackageReference, solution entries, and Directory.*.props apply the same
 * way they do for an equivalent .csproj.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FileCache } from '../src/core-open/utils/fs.js';
import { scanDotnetProjects } from '../src/core-open/scanners/dotnet-scanner.js';
import { collectLockfileGraph, toCycloneDx } from '../src/reporting/commands/sbom.js';
import type { ProjectScan, ScanArtifact } from '../src/reporting/types.js';

const fixture = fileURLToPath(new URL('./fixtures/fsharp-fsproj/', import.meta.url));

function artifact(projects: ProjectScan[]): ScanArtifact {
  return {
    schemaVersion: '1.0',
    timestamp: '2026-02-19T00:00:00.000Z',
    vibgrateVersion: '0.0.1',
    rootPath: 'fsharp-fsproj',
    drift: {
      score: 0,
      riskLevel: 'low',
      components: { runtimeScore: 0, frameworkScore: 0, dependencyScore: 0, eolScore: 0 },
    },
    findings: [],
    projects,
  };
}

describe('F# .fsproj projects', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  async function temp(): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vg-fsproj-'));
    dirs.push(dir);
    return dir;
  }

  async function write(dir: string, rel: string, text: string): Promise<void> {
    const file = path.join(dir, rel);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, text);
  }

  it('lists the fixture project with its target framework, NuGet deps, and SBOM components', async () => {
    const projects = await scanDotnetProjects(fixture, undefined, new FileCache());
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      type: 'dotnet',
      name: 'App',
      path: 'src/App',
      runtime: 'net8.0',
      targetFramework: 'net8.0',
    });
    const byName = new Map(projects[0]!.dependencies.map((row) => [row.package, row]));
    expect(byName.get('Newtonsoft.Json')).toMatchObject({
      section: 'dependencies',
      currentSpec: '13.0.3',
      resolvedVersion: '13.0.3',
    });
    expect(byName.get('Serilog')).toMatchObject({
      section: 'dependencies',
      currentSpec: '4.0.1',
      resolvedVersion: '4.0.1',
    });

    const scanArtifact = artifact(projects);
    const graph = collectLockfileGraph(scanArtifact, fixture);
    const cdx = toCycloneDx(scanArtifact, graph) as {
      components: Array<{ name: string; version: string }>;
    };
    expect(cdx.components.find((item) => item.name === 'Newtonsoft.Json')?.version).toBe('13.0.3');
    expect(cdx.components.find((item) => item.name === 'Serilog')?.version).toBe('4.0.1');
  });

  it('discovers an .fsproj that is only referenced from a .sln', async () => {
    const root = await temp();
    await write(
      root,
      'outside/App.fsproj',
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />
    <PackageReference Include="Serilog" Version="4.0.1" />
  </ItemGroup>
</Project>`,
    );
    await write(
      root,
      'repo/App.sln',
      `Microsoft Visual Studio Solution File, Format Version 12.00
Project("{F2A71F9B-5D33-465A-A702-920D77279786}") = "App", "..\\outside\\App.fsproj", "{8C4B5E2A-1D3F-4A6B-9C0E-7F8A1B2C3D4E}"
EndProject
`,
    );

    const projects = await scanDotnetProjects(path.join(root, 'repo'));
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ name: 'App', runtime: 'net8.0', targetFramework: 'net8.0' });
    expect(projects[0]!.dependencies.map((row) => row.package).sort()).toEqual(['Newtonsoft.Json', 'Serilog']);
  });

  it('takes TargetFramework from Directory.Build.props when the .fsproj sets none', async () => {
    const root = await temp();
    await write(
      root,
      'Directory.Build.props',
      `<Project>
  <PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
  </PropertyGroup>
</Project>`,
    );
    await write(root, 'src/App/App.fsproj', `<Project Sdk="Microsoft.NET.Sdk">\n</Project>\n`);
    await write(
      root,
      'src/Explicit/Explicit.fsproj',
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net9.0</TargetFramework>
  </PropertyGroup>
</Project>`,
    );

    const projects = await scanDotnetProjects(root, undefined, new FileCache());
    const byName = new Map(projects.map((project) => [project.name, project]));
    expect(byName.get('App')).toMatchObject({ runtime: 'net8.0', targetFramework: 'net8.0' });
    expect(byName.get('Explicit')).toMatchObject({ runtime: 'net9.0', targetFramework: 'net9.0' });
  });

  it('still scans .csproj, .vbproj, and .sqlproj next to an .fsproj', async () => {
    const root = await temp();
    const project = (tfm: string) => `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>${tfm}</TargetFramework>
  </PropertyGroup>
</Project>`;
    await write(root, 'App.fsproj', project('net8.0'));
    await write(root, 'Lib.csproj', project('net8.0'));
    await write(root, 'VbApp.vbproj', project('net7.0'));
    await write(root, 'Db.sqlproj', project('net8.0'));

    const projects = await scanDotnetProjects(root);
    const byName = new Map(projects.map((item) => [item.name, item]));
    expect([...byName.keys()].sort()).toEqual(['App', 'Db', 'Lib', 'VbApp']);
    expect(byName.get('Lib')?.runtime).toBe('net8.0');
    expect(byName.get('VbApp')?.runtime).toBe('net7.0');
    expect(byName.get('Db')?.runtime).toBe('net8.0');
    expect(byName.get('App')?.name).toBe('App');
  });
});
