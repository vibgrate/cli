/**
 * TOML strings can be basic ("..."), literal ('...') or triple-quoted. The
 * `[project]` name, `requires-python` and `dependencies` array, and Poetry
 * dependency tables, read every form the same way.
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
    rootPath: 'single-quoted',
    drift: {
      score: 0,
      riskLevel: 'low',
      components: { runtimeScore: 0, frameworkScore: 0, dependencyScore: 0, eolScore: 0 },
    },
    findings: [],
    projects,
  };
}

describe('pyproject.toml: single-quoted and triple-quoted TOML strings', () => {
  let root: string;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function scan(pyproject: string): Promise<ProjectScan> {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-pyproject-quotes-'));
    fs.writeFileSync(path.join(root, 'pyproject.toml'), pyproject);
    const projects = await scanPythonProjects(root, new PyPICache(new Semaphore(1), undefined, true));
    expect(projects).toHaveLength(1);
    return projects[0]!;
  }

  const deps = (project: ProjectScan) =>
    project.dependencies.map((dep) => [dep.package, dep.currentSpec, dep.section ?? 'dependencies']);

  it('reads a single-quoted requires-python and a dependencies array of single-quoted strings', async () => {
    const project = await scan([
      '[project]',
      "name = 'demo'",
      "requires-python = '>=3.11'",
      'dependencies = [',
      "    'requests>=2.31',",
      "    'click==8.1.7',",
      ']',
      '',
    ].join('\n'));

    expect(project.name).toBe('demo');
    expect(project.runtime).toBe('>=3.11');
    expect(deps(project)).toEqual([
      ['click', '==8.1.7', 'dependencies'],
      ['requests', '>=2.31', 'dependencies'],
    ]);

    const scanArtifact = artifact([project]);
    const cdx = toCycloneDx(scanArtifact, collectLockfileGraph(scanArtifact, root)) as {
      components: Array<{ name: string }>;
    };
    expect(cdx.components.map((component) => component.name).sort()).toEqual(['click', 'requests']);
  });

  it('keeps every entry of a mixed-quote dependencies array', async () => {
    const project = await scan([
      '[project]',
      'name = "demo"',
      'dependencies = [',
      "    'requests>=2.31',",
      '    "flask>=3.0",',
      "    '''rich>=13'''",
      ']',
      '',
    ].join('\n'));

    expect(deps(project)).toEqual([
      ['flask', '>=3.0', 'dependencies'],
      ['requests', '>=2.31', 'dependencies'],
      ['rich', '>=13', 'dependencies'],
    ]);
  });

  it('reads triple-quoted name and requires-python', async () => {
    const project = await scan([
      '[project]',
      'name = """demo"""',
      "requires-python = '''>=3.12'''",
      'dependencies = []',
      '',
    ].join('\n'));

    expect(project.name).toBe('demo');
    expect(project.runtime).toBe('>=3.12');
  });

  it('reads single-quoted Poetry versions, plain and inline, on main and group tables', async () => {
    const project = await scan([
      '[tool.poetry]',
      "name = 'app'",
      '',
      '[tool.poetry.dependencies]',
      "python = '^3.11'",
      "requests = '2.31.0'",
      "httpx = { version = '0.27.0' }",
      "psycopg = { version = '^3.1', optional = true }",
      "flask = \"3.0.0\"",
      '',
      '[tool.poetry.group.dev.dependencies]',
      "pytest = '8.0.0'",
      "ruff = { version = '0.4.0' }",
      '',
    ].join('\n'));

    expect(project.name).toBe('app');
    expect(project.runtime).toBe('^3.11');
    expect(deps(project)).toEqual([
      ['flask', '==3.0.0', 'dependencies'],
      ['httpx', '==0.27.0', 'dependencies'],
      ['psycopg', '==^3.1', 'optionalDependencies'],
      ['pytest', '==8.0.0', 'devDependencies'],
      ['requests', '==2.31.0', 'dependencies'],
      ['ruff', '==0.4.0', 'devDependencies'],
    ]);
  });

  it('leaves the runtime unset when requires-python is absent', async () => {
    const project = await scan([
      '[project]',
      "name = 'demo'",
      "dependencies = ['requests>=2.31']",
      '',
    ].join('\n'));

    expect(project.runtime).toBeUndefined();
    expect(deps(project)).toEqual([['requests', '>=2.31', 'dependencies']]);
  });
});
