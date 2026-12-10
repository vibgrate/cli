/**
 * `vg sbom export` expands `mix.lock` and names Elixir packages on Hex. A Hex
 * entry the scan did not declare is transitive with a `pkg:hex` purl. Git
 * entries are not components, and path and `in_umbrella` dependencies are
 * never in the file. A declared package keeps its optional or development
 * mark from `mix.exs`, and `--no-transitive` (no lockfile graph) keeps only
 * the declared rows. An umbrella app that names the shared lock with
 * `lockfile:` takes its versions from it, so its rows and the lock rows are
 * one component.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanElixirProjects } from '../src/core-open/scanners/elixir-scanner.js';
import { scanPolyglotProjects } from '../src/core-open/scanners/polyglot-scanner.js';
import { FileCache } from '../src/core-open/utils/fs.js';
import { LockfileParseError } from '../src/core-open/utils/lockfile-parse.js';
import { collectLockfileGraph, toCycloneDx, toSpdx } from '../src/reporting/commands/sbom.js';
import type { ProjectScan, ScanArtifact } from '../src/reporting/types.js';

function mixExs(app: string, options: string[], deps: string[]): string {
  return [
    `defmodule ${app[0]!.toUpperCase()}${app.slice(1)}.MixProject do`,
    '  use Mix.Project',
    '',
    '  def project do',
    '    [',
    `      app: :${app},`,
    '      version: "0.1.0",',
    ...options.map((option) => `      ${option},`),
    '      elixir: "~> 1.15",',
    '      deps: deps()',
    '    ]',
    '  end',
    '',
    '  defp deps do',
    '    [',
    deps.map((dep) => `      ${dep}`).join(',\n'),
    '    ]',
    '  end',
    'end',
    '',
  ].join('\n');
}

const APP_DEPS = [
  '{:phoenix, "~> 1.7"}',
  '{:jason, "~> 1.4", optional: true}',
  '{:credo, "~> 1.7", only: [:dev, :test], runtime: false}',
  '{:my_dep, git: "https://example.com/my_dep.git", tag: "0.1.0"}',
  '{:local_utils, path: "../local_utils"}',
];

function hex(app: string, version: string, deps = '[]'): string {
  return `  "${app}": {:hex, :${app}, "${version}", "${'a'.repeat(64)}", [:mix], ${deps}, "hexpm", "${'b'.repeat(64)}"},`;
}

const MIX_LOCK = [
  '%{',
  hex('bunt', '1.0.0'),
  hex('castore', '1.0.8'),
  hex('credo', '1.7.7', '[{:bunt, "~> 0.2.1 or ~> 1.0", [hex: :bunt, repo: "hexpm", optional: false]}, {:jason, "~> 1.0", [hex: :jason, repo: "hexpm", optional: false]}]'),
  hex('jason', '1.4.4', '[{:decimal, "~> 1.0 or ~> 2.0", [hex: :decimal, repo: "hexpm", optional: true]}]'),
  '  "my_dep": {:git, "https://example.com/my_dep.git", "0123456789abcdef0123456789abcdef01234567", [tag: "0.1.0"]},',
  hex(
    'phoenix',
    '1.7.14',
    '[{:castore, ">= 0.0.0", [hex: :castore, repo: "hexpm", optional: false]}, {:jason, "~> 1.0", [hex: :jason, repo: "hexpm", optional: true]}, {:plug, "~> 1.14", [hex: :plug, repo: "hexpm", optional: false]}]',
  ),
  hex('plug', '1.16.1'),
  // An older entry: no repository and no outer checksum.
  `  "telemetry": {:hex, :telemetry, "1.2.1", "${'c'.repeat(64)}", [:rebar3], []},`,
  '}',
  '',
].join('\n');

function artifact(projects: ProjectScan[]): ScanArtifact {
  return {
    schemaVersion: '1.0',
    timestamp: '2026-02-19T00:00:00.000Z',
    vibgrateVersion: '0.0.1',
    rootPath: 'mix-app',
    drift: {
      score: 0,
      riskLevel: 'low',
      components: { runtimeScore: 0, frameworkScore: 0, dependencyScore: 0, eolScore: 0 },
    },
    findings: [],
    projects,
  };
}

type CdxComponent = {
  name: string;
  version: string;
  purl?: string;
  scope?: string;
  properties: Array<{ name: string; value: string }>;
};

type Cdx = {
  components: CdxComponent[];
  dependencies?: unknown;
};

type Spdx = {
  packages: Array<{ name: string; externalRefs?: Array<{ referenceLocator: string }> }>;
  relationships?: Array<{ spdxElementId: string; relatedSpdxElementId: string; relationshipType: string }>;
};

function vibScope(cdx: Cdx, name: string): string | undefined {
  return cdx.components.find((row) => row.name === name)?.properties.find((property) => property.name === 'vibgrate:scope')?.value;
}

function relNames(spdx: Spdx, kind: string): string[] {
  return (spdx.relationships ?? [])
    .filter((rel) => rel.relationshipType === kind)
    .map((rel) => spdx.packages[Number(rel.spdxElementId.replace('SPDXRef-Package-', '')) - 1]!.name);
}

function rows(cdx: Cdx): string[] {
  return cdx.components.map((row) => `${row.name}@${row.version}:${vibScope(cdx, row.name)}:${row.scope ?? '-'}:${row.purl}`).sort();
}

describe('sbom export: mix.lock', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
    roots.length = 0;
  });

  function tempRoot(label: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `vg-sbom-mix-${label}-`));
    roots.push(dir);
    return dir;
  }

  function write(root: string, rel: string, body: string): void {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }

  const scan = (root: string): Promise<ProjectScan[]> => scanElixirProjects(root, undefined, new FileCache(), undefined, true);

  async function exported(root: string): Promise<{ projects: ProjectScan[]; cdx: Cdx; spdx: Spdx; again: string }> {
    const projects = await scan(root);
    const scanArtifact = artifact(projects);
    const graph = collectLockfileGraph(scanArtifact, root);
    const cdx = toCycloneDx(scanArtifact, graph) as Cdx;
    return {
      projects,
      cdx,
      spdx: toSpdx(scanArtifact, graph) as Spdx,
      again: JSON.stringify(toCycloneDx(scanArtifact, collectLockfileGraph(scanArtifact, root))),
    };
  }

  it('exports lockfile-only Hex packages with hex purls, keeps the mix.exs marks, and leaves git and path dependencies out', async () => {
    const root = tempRoot('app');
    write(root, 'mix.exs', mixExs('app', [], APP_DEPS));
    write(root, 'mix.lock', MIX_LOCK);

    const first = await exported(root);
    expect(first.again).toBe(JSON.stringify(first.cdx));
    expect(first.projects).toHaveLength(1);
    expect(first.projects[0]!.dependencies.map((dep) => [dep.package, dep.resolvedVersion])).toEqual([
      ['phoenix', '1.7.14'],
      ['jason', '1.4.4'],
      ['credo', '1.7.7'],
    ]);

    const byName = new Map(first.cdx.components.map((row) => [row.name, row]));
    expect([...byName.keys()].sort()).toEqual(['bunt', 'castore', 'credo', 'jason', 'phoenix', 'plug', 'telemetry']);
    for (const absent of ['my_dep', 'local_utils', 'decimal', 'app']) {
      expect(byName.has(absent)).toBe(false);
    }
    expect(first.spdx.packages.map((pkg) => pkg.name).sort()).toEqual([...byName.keys()].sort());
    for (const doc of [first.cdx, first.spdx]) {
      expect(JSON.stringify(doc)).not.toContain('pkg:npm/');
      expect(JSON.stringify(doc)).not.toContain('recorded as npm');
    }

    for (const [name, version] of [
      ['bunt', '1.0.0'],
      ['castore', '1.0.8'],
      ['plug', '1.16.1'],
      ['telemetry', '1.2.1'],
    ] as const) {
      expect(byName.get(name)).toMatchObject({ version, purl: `pkg:hex/${name}@${version}` });
      expect(byName.get(name)?.scope).toBeUndefined();
      expect(vibScope(first.cdx, name)).toBe('transitive');
      expect(first.spdx.packages.find((pkg) => pkg.name === name)?.externalRefs?.[0]?.referenceLocator).toBe(`pkg:hex/${name}@${version}`);
    }

    expect(byName.get('phoenix')).toMatchObject({ version: '1.7.14', purl: 'pkg:hex/phoenix@1.7.14' });
    expect(byName.get('phoenix')?.scope).toBeUndefined();
    expect(byName.get('jason')).toMatchObject({ version: '1.4.4', purl: 'pkg:hex/jason@1.4.4', scope: 'optional' });
    expect(byName.get('credo')).toMatchObject({ version: '1.7.7', purl: 'pkg:hex/credo@1.7.7', scope: 'excluded' });
    for (const name of ['phoenix', 'jason', 'credo']) {
      expect(vibScope(first.cdx, name)).toBe('direct');
      expect(first.cdx.components.filter((row) => row.name === name)).toHaveLength(1);
    }

    expect(first.cdx.dependencies).toBeUndefined();
    expect(relNames(first.spdx, 'DEV_DEPENDENCY_OF')).toEqual(['credo']);
    expect(relNames(first.spdx, 'OPTIONAL_DEPENDENCY_OF')).toEqual(['jason']);
    expect(first.spdx.relationships?.some((rel) => rel.relationshipType === 'DEPENDS_ON')).toBe(false);

    // `--no-transitive` exports the scan without the lockfile graph.
    expect(rows(toCycloneDx(artifact(first.projects)) as Cdx)).toEqual([
      'credo@1.7.7:direct:excluded:pkg:hex/credo@1.7.7',
      'jason@1.4.4:direct:optional:pkg:hex/jason@1.4.4',
      'phoenix@1.7.14:direct:-:pkg:hex/phoenix@1.7.14',
    ]);
  });

  it('names a renamed dependency by its Hex package, pinned from its app entry, as one direct row', async () => {
    const root = tempRoot('rename');
    write(root, 'mix.exs', mixExs('app', [], ['{:poison_alias, "~> 3.0", hex: :poison}', '{:plug, "~> 1.16"}']));
    write(
      root,
      'mix.lock',
      ['%{', `  "poison_alias": {:hex, :poison, "3.1.0", "${'a'.repeat(64)}", [:mix], [], "hexpm", "${'b'.repeat(64)}"},`, hex('plug', '1.16.1'), '}', ''].join('\n'),
    );
    const first = await exported(root);
    expect(first.projects[0]!.dependencies.map((dep) => [dep.package, dep.resolvedVersion])).toEqual([
      ['poison', '3.1.0'],
      ['plug', '1.16.1'],
    ]);
    expect(rows(first.cdx)).toEqual(['plug@1.16.1:direct:-:pkg:hex/plug@1.16.1', 'poison@3.1.0:direct:-:pkg:hex/poison@3.1.0']);
    expect(JSON.stringify(first.cdx)).not.toContain('poison_alias');
    expect(JSON.stringify(first.spdx)).not.toContain('poison_alias');
  });

  it('keeps git, path and in_umbrella tuples out of the generic manifest rows too', async () => {
    const root = tempRoot('generic');
    write(root, 'mix.exs', mixExs('app', [], [...APP_DEPS, '{:core, in_umbrella: true}', '{:forked, github: "me/forked"}']));
    const generic = await scanPolyglotProjects(root, new FileCache());
    const elixir = generic.filter((project) => project.type === 'elixir');
    expect(elixir).toHaveLength(1);
    expect(elixir[0]!.dependencies.map((dep) => dep.package)).toEqual(['credo', 'jason', 'phoenix']);
  });

  it('reads a CRLF mix.lock the same way', async () => {
    const root = tempRoot('crlf');
    write(root, 'mix.exs', mixExs('app', [], APP_DEPS));
    write(root, 'mix.lock', MIX_LOCK);
    const lf = await exported(root);
    write(root, 'mix.lock', MIX_LOCK.replace(/\n/g, '\r\n'));
    const crlf = await exported(root);
    expect(rows(crlf.cdx)).toEqual(rows(lf.cdx));
    expect(rows(crlf.cdx)).toHaveLength(7);
  });

  it('fails the scan and the export when mix.lock is truncated, without echoing the file', async () => {
    const root = tempRoot('bad');
    const secret = 'hex_token_DDDDDDDDDDDDDDDDDDDD';
    write(root, 'mix.exs', mixExs('app', [], APP_DEPS));
    write(root, 'mix.lock', ['%{', hex('jason', '1.4.4'), `  "my_dep": {:git, "https://${secret}@example.com/my_dep.git", "0123`].join('\n'));

    const scanError = await scan(root).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(scanError).toBeInstanceOf(LockfileParseError);
    expect((scanError as Error).message).not.toContain(secret);

    const scanArtifact = artifact([
      {
        type: 'elixir',
        path: '.',
        name: 'app',
        frameworks: [],
        dependencies: [],
        dependencyAgeBuckets: { current: 0, oneBehind: 0, twoPlusBehind: 0, unknown: 0 },
      },
    ]);
    let exportError: unknown;
    try {
      collectLockfileGraph(scanArtifact, root);
    } catch (err) {
      exportError = err;
    }
    expect(exportError).toBeInstanceOf(LockfileParseError);
    const message = (exportError as Error).message;
    expect(message).toContain('mix.lock');
    expect(message).toContain('truncated or invalid mix.lock');
    expect(message).not.toContain(secret);
  });

  it('pins an umbrella app from the lock its lockfile: option names, so its rows and the lock rows are one component', async () => {
    const root = tempRoot('umbrella');
    write(root, 'mix.exs', ['defmodule Umbrella.MixProject do', '  use Mix.Project', '', '  def project do', '    [apps_path: "apps", version: "0.1.0", deps: []]', '  end', 'end', ''].join('\n'));
    write(root, 'mix.lock', MIX_LOCK);
    const shared = ['build_path: "../../_build"', 'config_path: "../../config/config.exs"', 'deps_path: "../../deps"', 'lockfile: "../../mix.lock"'];
    write(root, 'apps/web/mix.exs', mixExs('web', shared, ['{:phoenix, "~> 1.7"}', '{:jason, "~> 1.4", optional: true}']));
    write(root, 'apps/core/mix.exs', mixExs('core', shared, ['{:plug, "~> 1.16"}']));

    const first = await exported(root);
    const byPath = new Map(first.projects.map((project) => [project.path, project]));
    expect([...byPath.keys()].sort()).toEqual(['.', 'apps/core', 'apps/web']);
    expect(byPath.get('apps/web')!.dependencies.map((dep) => [dep.package, dep.resolvedVersion])).toEqual([
      ['phoenix', '1.7.14'],
      ['jason', '1.4.4'],
    ]);
    expect(byPath.get('apps/core')!.dependencies.map((dep) => [dep.package, dep.resolvedVersion])).toEqual([['plug', '1.16.1']]);
    expect(rows(first.cdx)).toEqual([
      'bunt@1.0.0:transitive:-:pkg:hex/bunt@1.0.0',
      'castore@1.0.8:transitive:-:pkg:hex/castore@1.0.8',
      'credo@1.7.7:transitive:-:pkg:hex/credo@1.7.7',
      'jason@1.4.4:direct:optional:pkg:hex/jason@1.4.4',
      'phoenix@1.7.14:direct:-:pkg:hex/phoenix@1.7.14',
      'plug@1.16.1:direct:-:pkg:hex/plug@1.16.1',
      'telemetry@1.2.1:transitive:-:pkg:hex/telemetry@1.2.1',
    ]);

    // Scanned alone, the app's `lockfile:` points outside the scan root, so it is not read.
    const alone = await scan(path.join(root, 'apps', 'core'));
    expect(alone[0]!.dependencies.map((dep) => dep.resolvedVersion)).toEqual([null]);

    // An app without `lockfile:` reads only a mix.lock beside its own mix.exs.
    write(root, 'apps/side/mix.exs', mixExs('side', [], ['{:plug, "~> 1.16"}']));
    const side = (await scan(root)).find((project) => project.path === 'apps/side')!;
    expect(side.dependencies.map((dep) => dep.resolvedVersion)).toEqual([null]);
  });
});
