/**
 * A requirement can name extras in square brackets (`celery[redis]>=5.4`). That
 * `]` is part of the quoted string, so the `[project] dependencies` array goes
 * on after it. A `]` in a comment does not end the array either.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PyPICache } from '../src/core-open/scanners/pypi-cache.js';
import { scanPythonProjects } from '../src/core-open/scanners/python-scanner.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';
import { collectLockfileGraph, toCycloneDx } from '../src/reporting/commands/sbom.js';
import type { ProjectScan, ScanArtifact } from '../src/reporting/types.js';

function artifact(projects: ProjectScan[]): ScanArtifact {
  return {
    schemaVersion: '1.0',
    timestamp: '2026-02-19T00:00:00.000Z',
    vibgrateVersion: '0.0.1',
    rootPath: 'pyproject-extras',
    drift: {
      score: 0,
      riskLevel: 'low',
      components: { runtimeScore: 0, frameworkScore: 0, dependencyScore: 0, eolScore: 0 },
    },
    findings: [],
    projects,
  };
}

describe('pyproject.toml: requirements with extras in [project] dependencies', () => {
  let root: string;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function scan(lines: string[]): Promise<ProjectScan> {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-pyproject-extras-'));
    fs.writeFileSync(path.join(root, 'pyproject.toml'), ['[project]', 'name = "demo"', ...lines, ''].join('\n'));
    const projects = await scanPythonProjects(root, new PyPICache(new Semaphore(1), undefined, true));
    expect(projects).toHaveLength(1);
    return projects[0]!;
  }

  const deps = (project: ProjectScan) =>
    project.dependencies.map((dep) => [dep.package, dep.currentSpec, dep.section ?? 'dependencies']);

  it('keeps the dependencies that come after one with an extra', async () => {
    const project = await scan([
      'dependencies = [',
      '    "flask>=3.0",',
      '    "celery[redis]>=5.4",',
      '    "pydantic>=2.7",',
      '    "httpx>=0.27",',
      ']',
    ]);

    expect(deps(project)).toEqual([
      ['celery', '>=5.4', 'dependencies'],
      ['flask', '>=3.0', 'dependencies'],
      ['httpx', '>=0.27', 'dependencies'],
      ['pydantic', '>=2.7', 'dependencies'],
    ]);

    const scanArtifact = artifact([project]);
    const cdx = toCycloneDx(scanArtifact, collectLockfileGraph(scanArtifact, root)) as {
      components: Array<{ name: string }>;
    };
    expect(cdx.components.map((component) => component.name).sort()).toEqual([
      'celery',
      'flask',
      'httpx',
      'pydantic',
    ]);
  });

  it.each<[string, string, Array<[string, string]>]>([
    ['one line', `["requests[socks]>=2.31", "flask>=3.0"]`, [['flask', '>=3.0'], ['requests', '>=2.31']]],
    ['single quotes', `['requests[socks]>=2.31', 'flask>=3.0']`, [['flask', '>=3.0'], ['requests', '>=2.31']]],
    ['triple quotes', `["""requests[socks]>=2.31""", '''flask>=3.0''']`, [['flask', '>=3.0'], ['requests', '>=2.31']]],
    ['several extras', `["uvicorn[standard, http2]>=0.30,<1", "flask>=3.0"]`, [['flask', '>=3.0'], ['uvicorn', '>=0.30,<1']]],
    ['no version', `["uvicorn[standard]", "flask>=3.0"]`, [['flask', '>=3.0'], ['uvicorn', '*']]],
    ['a marker', `["requests[socks]>=2.31; python_version < '3.13'", "flask>=3.0"]`, [['flask', '>=3.0'], ['requests', '>=2.31']]],
    ['first and last in the list', `["pydantic[email]>=2.7", "flask>=3.0", "requests[socks]>=2.31"]`, [['flask', '>=3.0'], ['pydantic', '>=2.7'], ['requests', '>=2.31']]],
  ])('reads a requirement with extras: %s', async (_label, list, expected) => {
    const project = await scan([`dependencies = ${list}`]);

    expect(deps(project)).toEqual(expected.map(([name, spec]) => [name, spec, 'dependencies']));
  });

  it('reads past a `]` in a comment', async () => {
    const project = await scan([
      'dependencies = [',
      '    "flask>=3.0",  # see [1]',
      "    # not pandas[performance], it's too big",
      '    "pandas>=2.2",',
      ']',
    ]);

    expect(deps(project)).toEqual([
      ['flask', '>=3.0', 'dependencies'],
      ['pandas', '>=2.2', 'dependencies'],
    ]);
  });

  it('reads triple-quoted requirements that end in quotes of their own', async () => {
    const project = await scan([
      `dependencies = ["""tomli>=2; python_version < "3.11"""", """click>=8; extra == """"", "flask>=3.0"]`,
      'keywords = ["queue"]',
      '',
      '[project.optional-dependencies]',
      `docs = ["""sphinx>=7; python_version >= "3.11"""", "furo>=2024.8.6"]`,
      '',
      '[dependency-groups]',
      `dev = ["""pytest>=8; python_version >= "3.9"""", "ruff>=0.6"]`,
    ]);

    expect(deps(project)).toEqual([
      ['click', '>=8', 'dependencies'],
      ['flask', '>=3.0', 'dependencies'],
      ['furo', '>=2024.8.6', 'optionalDependencies'],
      ['pytest', '>=8', 'devDependencies'],
      ['ruff', '>=0.6', 'devDependencies'],
      ['sphinx', '>=7', 'optionalDependencies'],
      ['tomli', '>=2', 'dependencies'],
    ]);
  });

  it('stops at the end of the list', async () => {
    const project = await scan([
      'dependencies = ["celery[redis]>=5.4"]',
      'keywords = ["queue"]',
      '',
      '[tool.demo]',
      'names = ["not-a-dependency"]',
    ]);

    expect(deps(project)).toEqual([['celery', '>=5.4', 'dependencies']]);
  });

  it('reads nothing from an empty list or from one with no closing bracket', async () => {
    expect(deps(await scan(['dependencies = []', 'keywords = ["queue"]']))).toEqual([]);
    fs.rmSync(root, { recursive: true, force: true });
    expect(deps(await scan(['dependencies = [', '    "flask>=3.0",']))).toEqual([]);
  });

  it('keeps a dependency that a dev group repeats as a production row', async () => {
    const project = await scan([
      'dependencies = ["celery[redis]>=5.4", "httpx>=0.27"]',
      '',
      '[dependency-groups]',
      'dev = ["httpx>=0.27", "pytest>=8.0"]',
    ]);

    expect(deps(project)).toEqual([
      ['celery', '>=5.4', 'dependencies'],
      ['httpx', '>=0.27', 'dependencies'],
      ['pytest', '>=8.0', 'devDependencies'],
    ]);
  });
});
