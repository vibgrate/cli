/**
 * Versions in a pom.xml or a .NET project file are text. As a number, `1.10`
 * is `1.1`, which is another release with other advisories.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeCatalog } from '../src/core-open/runtimes/types.js';
import { scanDotnetProjects } from '../src/core-open/scanners/dotnet-scanner.js';
import { scanJavaProjects } from '../src/core-open/scanners/java-scanner.js';
import { MavenCache } from '../src/core-open/scanners/maven-cache.js';
import type { ProjectScan } from '../src/core-open/types.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-xml-versions-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(rel: string, text: string): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** `package → [currentSpec, resolvedVersion]` for the project with this name. */
function versions(projects: ProjectScan[], name: string): Record<string, [string, string | null]> {
  const project = projects.find((candidate) => candidate.name === name);
  expect(project, `project ${name}`).toBeDefined();
  return Object.fromEntries(
    project!.dependencies.map((dep) => [dep.package, [dep.currentSpec, dep.resolvedVersion]]),
  );
}

describe('versions in pom.xml', () => {
  async function scan(catalog?: RuntimeCatalog): Promise<ProjectScan[]> {
    const cache = new MavenCache(new Semaphore(1));
    vi.spyOn(cache, 'get').mockImplementation(async () => ({
      latest: null,
      stableVersions: [],
      latestStableOverall: null,
    }));
    return scanJavaProjects(root, cache, undefined, undefined, catalog);
  }

  const dependency = (artifactId: string, version: string) =>
    `<dependency><groupId>g</groupId><artifactId>${artifactId}</artifactId>${version}</dependency>`;

  const pom = (artifactId: string, body: string) =>
    `<project><groupId>com.example</groupId><artifactId>${artifactId}</artifactId>${body}</project>`;

  it.each([
    ['1.10', '1.10.0'],
    ['2.0', '2.0.0'],
    ['20.0', '20.0.0'],
    ['  1.10  ', '1.10.0'],
    ['1.8', '1.8.0'],
    ['1.2.3', '1.2.3'],
    // A real commons-io release.
    ['20030203.000550', null],
  ])('keeps <version>%s</version> as written', async (written, resolved) => {
    write('pom.xml', pom('app', `<dependencies>${dependency('lib', `<version>${written}</version>`)}</dependencies>`));
    expect(versions(await scan(), 'app')).toEqual({ 'g:lib': [written.trim(), resolved] });
  });

  it('keeps versions from properties, dependencyManagement, profiles and a parent', async () => {
    const parent = '<parent><groupId>com.example</groupId><artifactId>parent</artifactId><version>1.10</version></parent>';
    write('pom.xml', pom('parent', `<version>1.10</version><dependencyManagement><dependencies>
      ${dependency('from-parent', '<version>4.10</version>')}
    </dependencies></dependencyManagement>`));
    write('app/pom.xml', pom('app', `${parent}
      <properties><lib.version>3.10</lib.version></properties>
      <dependencies>
        ${dependency('from-parent', '')}
        ${dependency('from-property', '<version>${lib.version}</version>')}
        ${dependency('from-project', '<version>${project.version}</version>')}
      </dependencies>
      <dependencyManagement><dependencies>${dependency('from-pin', '<version>5.10</version>')}</dependencies></dependencyManagement>
      <profiles><profile><dependencies>${dependency('from-profile', '<version>6.10</version>')}</dependencies></profile></profiles>`));

    expect(versions(await scan(), 'app')).toEqual({
      'g:from-parent': ['4.10', '4.10.0'],
      'g:from-property': ['3.10', '3.10.0'],
      'g:from-project': ['1.10', '1.10.0'],
      'g:from-pin': ['5.10', '5.10.0'],
      'g:from-profile': ['6.10', '6.10.0'],
    });
  });

  it('does not take a parent 1.1 for the parent 1.10', async () => {
    write('pom.xml', pom('parent', `<version>1.1</version><dependencyManagement><dependencies>
      ${dependency('lib', '<version>9.9.9</version>')}
    </dependencies></dependencyManagement>`));
    write('app/pom.xml', `<project>
      <parent><groupId>com.example</groupId><artifactId>parent</artifactId><version>1.10</version></parent>
      <artifactId>app</artifactId>
      <dependencies>${dependency('lib', '')}</dependencies>
    </project>`);
    expect(versions(await scan(), 'app')).toEqual({});
  });

  it('links a module whose directory is named 2.10', async () => {
    write('pom.xml', pom('parent', '<modules><module>2.10</module></modules>'));
    const [project] = await scan();
    expect(project!.projectReferences).toEqual([{ path: '2.10', name: '2.10', refType: 'project' }]);
  });

  it.each([
    ['1.8', '2001-01-08'],
    ['11.0', '2001-01-11'],
    ['11.0.22', '2001-01-11'],
    ['11.0.1.13', '2001-01-11'],
    ['17', '2001-01-17'],
    ['21.0', '2001-01-21'],
  ])('finds the end-of-life date of Java %s', async (version, eol) => {
    const catalog: RuntimeCatalog = {
      generatedAt: '2020-01-01T00:00:00.000Z',
      source: 'endoflife.date',
      products: {
        java: {
          product: 'java',
          cycles: [
            { cycle: '8', releaseDate: '2000-01-08', eol: '2001-01-08' },
            { cycle: '11', releaseDate: '2000-01-11', eol: '2001-01-11' },
            { cycle: '17', releaseDate: '2000-01-17', eol: '2001-01-17' },
            { cycle: '21', releaseDate: '2000-01-21', eol: '2001-01-21' },
          ],
        },
      },
    };
    write('pom.xml', pom('app', `<properties><java.version>${version}</java.version></properties>`));
    const [project] = await scan(catalog);
    expect(project).toMatchObject({ runtime: `Java ${version}`, runtimeEol: true, runtimeEolDate: eol });
  });
});

describe('versions in .NET project files', () => {
  it('reads the same version from an element as from an attribute', async () => {
    write('Directory.Packages.props', `<Project><ItemGroup>
      <PackageVersion Include="Central.Element"><Version>1.10</Version></PackageVersion>
      <PackageVersion Include="Central.Attribute" Version="1.10" />
    </ItemGroup></Project>`);
    write('App.csproj', `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>
      <PackageReference Include="Central.Element" />
      <PackageReference Include="Central.Attribute" />
      <PackageReference Include="Inline.Element"><Version>3.10</Version></PackageReference>
      <PackageReference Include="Inline.Attribute" Version="3.10" />
      <PackageReference Include="Override.Element"><VersionOverride>4.20</VersionOverride></PackageReference>
      <PackageReference Include="Override.Attribute" VersionOverride="4.20" />
    </ItemGroup></Project>`);

    const app = versions(await scanDotnetProjects(root), 'App');
    expect(Object.fromEntries(Object.entries(app).map(([name, [spec]]) => [name, spec]))).toEqual({
      'Central.Element': '1.10',
      'Central.Attribute': '1.10',
      'Inline.Element': '3.10',
      'Inline.Attribute': '3.10',
      'Override.Element': '4.20',
      'Override.Attribute': '4.20',
    });
  });
});
