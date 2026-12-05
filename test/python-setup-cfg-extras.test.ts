/**
 * setup.cfg `[options.extras_require]`: each extra's requirements are optional
 * rows, as PEP 621 `[project.optional-dependencies]` requirements are. A name
 * that `install_requires` also lists stays a production row with that spec.
 * Extra names are not packages.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PyPICache } from '../src/core-open/scanners/pypi-cache.js';
import { scanPythonProjects } from '../src/core-open/scanners/python-scanner.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';
import { collectLockfileGraph, toCycloneDx, toSpdx } from '../src/reporting/commands/sbom.js';
import type { ProjectScan, ScanArtifact } from '../src/reporting/types.js';

const LOCKFILE = `[[package]]
name = "httpx"
version = "0.27.2"

[[package]]
name = "psycopg"
version = "3.1.18"
`;

function artifact(projects: ProjectScan[]): ScanArtifact {
  return {
    schemaVersion: '1.0',
    timestamp: '2026-02-19T00:00:00.000Z',
    vibgrateVersion: '0.0.1',
    rootPath: 'setup-cfg-extras',
    drift: {
      score: 0,
      riskLevel: 'low',
      components: { runtimeScore: 0, frameworkScore: 0, dependencyScore: 0, eolScore: 0 },
    },
    findings: [],
    projects,
  };
}

describe('setup.cfg: [options.extras_require]', () => {
  let root: string;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function scanRoot(files: Record<string, string>): Promise<ProjectScan[]> {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-setup-cfg-extras-'));
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, name), content);
    return scanPythonProjects(root, new PyPICache(new Semaphore(1), undefined, true));
  }

  async function scan(setupCfg: string): Promise<ProjectScan> {
    const projects = await scanRoot({ 'setup.cfg': setupCfg });
    expect(projects).toHaveLength(1);
    return projects[0]!;
  }

  const deps = (project: ProjectScan) =>
    project.dependencies
      .map((dep) => [dep.package, dep.currentSpec, dep.section ?? 'dependencies'])
      .sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));

  it('reads one extra whose requirements span lines as optional rows', async () => {
    const project = await scan(`[metadata]
name = app

[options]
install_requires =
    requests>=2.31

[options.extras_require]
dev =
    pytest>=7
    ruff
`);
    expect(deps(project)).toEqual([
      ['pytest', '>=7', 'optionalDependencies'],
      ['requests', '>=2.31', 'dependencies'],
      ['ruff', '*', 'optionalDependencies'],
    ]);
  });

  it('reads several extras, one-line values split at semicolons, and no extra names', async () => {
    const project = await scan(`[options.extras_require]
dev =
    pytest>=7
    # a comment line is skipped
    tomli; python_version < "3.11"
docs = sphinx>=7
pdf = ReportLab>=1.2; RXP
`);
    expect(deps(project)).toEqual([
      ['RXP', '*', 'optionalDependencies'],
      ['ReportLab', '>=1.2', 'optionalDependencies'],
      ['pytest', '>=7', 'optionalDependencies'],
      ['sphinx', '>=7', 'optionalDependencies'],
      ['tomli', '*', 'optionalDependencies'],
    ]);
  });

  it('keeps a package that install_requires also lists as a production row with its own spec', async () => {
    const project = await scan(`[options]
install_requires =
    psycopg>=3.1
    httpx>=0.27

[options.extras_require]
postgres = psycopg[binary]>=3.2
db =
    psycopg>=3.0
`);
    expect(deps(project)).toEqual([
      ['httpx', '>=0.27', 'dependencies'],
      ['psycopg', '>=3.1', 'dependencies'],
    ]);
  });

  it('leaves a setup.cfg without an extras section unchanged', async () => {
    const project = await scan(`[metadata]
name = app

[options]
install_requires =
    requests>=2.31
`);
    expect(deps(project)).toEqual([['requests', '>=2.31', 'dependencies']]);
  });

  it('adds nothing for an empty extras section or an extra with no requirements', async () => {
    const project = await scan(`[options]
install_requires =
    requests>=2.31

[options.extras_require]
dev =
# nothing yet

[flake8]
max-line-length = 100
`);
    expect(deps(project)).toEqual([['requests', '>=2.31', 'dependencies']]);
  });

  it('drops a marker that a one-line value leaves as a part of its own', async () => {
    const project = await scan(`[options.extras_require]
docs = sphinx>=7;python_version>="3.9"
`);
    expect(deps(project)).toEqual([['sphinx', '>=7', 'optionalDependencies']]);
  });

  it('marks an extra optional in the SBOM and leaves install_requires unmarked', async () => {
    const projects = await scanRoot({
      'setup.cfg': `[metadata]
name = app

[options]
install_requires =
    httpx>=0.27

[options.extras_require]
db =
    psycopg>=3.1
`,
      'poetry.lock': LOCKFILE,
    });
    const scanArtifact = artifact(projects);
    const graph = collectLockfileGraph(scanArtifact, root);

    const cdx = toCycloneDx(scanArtifact, graph) as {
      components: Array<{ name: string; scope?: string; properties: Array<{ name: string; value: string }> }>;
    };
    const byName = new Map(cdx.components.map((component) => [component.name, component]));
    const vibScope = (name: string): string | undefined =>
      byName.get(name)?.properties.find((property) => property.name === 'vibgrate:scope')?.value;
    expect(byName.get('psycopg')?.scope).toBe('optional');
    expect(byName.get('httpx')?.scope).toBeUndefined();
    expect(vibScope('psycopg')).toBe('direct');
    expect(vibScope('httpx')).toBe('direct');

    const spdx = toSpdx(scanArtifact, graph) as {
      packages: Array<{ name: string }>;
      relationships: Array<{ spdxElementId: string; relatedSpdxElementId: string; relationshipType: string }>;
    };
    const id = (name: string): string => `SPDXRef-Package-${spdx.packages.findIndex((pkg) => pkg.name === name) + 1}`;
    expect(spdx.relationships).toEqual([
      {
        spdxElementId: id('psycopg'),
        relatedSpdxElementId: 'SPDXRef-DOCUMENT',
        relationshipType: 'OPTIONAL_DEPENDENCY_OF',
      },
    ]);
  });
});
