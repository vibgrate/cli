import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PyPICache } from '../src/core-open/scanners/pypi-cache.js';
import { scanPythonProjects } from '../src/core-open/scanners/python-scanner.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';
import type { ProjectScan } from '../src/reporting/types.js';

describe('setup.py literals', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  async function scanRoot(files: Record<string, string>): Promise<ProjectScan> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-setup-py-'));
    roots.push(root);
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(root, name), content);
    const projects = await scanPythonProjects(root, new PyPICache(new Semaphore(1), undefined, true));
    expect(projects).toHaveLength(1);
    return projects[0]!;
  }

  const deps = (project: ProjectScan) =>
    project.dependencies
      .map((dep) => [dep.package, dep.currentSpec, dep.section ?? 'dependencies'])
      .sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));

  it('reads literal metadata and requirements from a setup.py-only project', async () => {
    const project = await scanRoot({
      'setup.py': `from setuptools import setup

setup(
    name="literal-app",
    python_requires=">=3.9",
    install_requires=["requests>=2.31", "urllib3"],
)
`,
    });

    expect(project.name).toBe('literal-app');
    expect(project.runtime).toBe('>=3.9');
    expect(deps(project)).toEqual([
      ['requests', '>=2.31', 'dependencies'],
      ['urllib3', '*', 'dependencies'],
    ]);
  });

  it('reads literal extras as optional unless install_requires already includes the package', async () => {
    const project = await scanRoot({
      'setup.py': `import setuptools

setuptools.setup(
    install_requires=["httpx>=0.27"],
    extras_require={
        "db": ["psycopg>=3.1", "httpx<0.25"],
        "docs": "sphinx>=7",
    },
)
`,
    });

    expect(deps(project)).toEqual([
      ['httpx', '>=0.27', 'dependencies'],
      ['psycopg', '>=3.1', 'optionalDependencies'],
      ['sphinx', '>=7', 'optionalDependencies'],
    ]);
  });

  it('skips dynamic values without inventing requirements', async () => {
    const project = await scanRoot({
      'setup.py': `from setuptools import setup

setup(
    name=project_name(),
    python_requires=python_requirement(),
    install_requires=read_requirements(),
    extras_require=build_extras(),
)
`,
    });

    expect(project.name).not.toBe('dynamic-app');
    expect(project.runtime).toBeUndefined();
    expect(deps(project)).toEqual([]);
  });

  it('keeps setup.cfg production dependencies when pyproject lists the package only in a dependency group', async () => {
    const project = await scanRoot({
      'pyproject.toml': `[project]
name = "pyproject-app"

[dependency-groups]
dev = ["foo>=1"]
`,
      'setup.cfg': `[metadata]
name = cfg-app

[options]
install_requires =
    foo>=2
`,
    });

    expect(deps(project)).toEqual([
      ['foo', '>=2', 'dependencies'],
    ]);
  });

  it('prefers setup.cfg and pyproject.toml metadata and duplicate requirements', async () => {
    const setupCfgProject = await scanRoot({
      'setup.cfg': `[metadata]
name = cfg-app

[options]
python_requires = >=3.10
install_requires =
    shared>=2
`,
      'setup.py': `from setuptools import setup

setup(
    name="setup-app",
    python_requires=">=3.8",
    install_requires=["shared<2", "setup-only"],
)
`,
    });
    expect(setupCfgProject.name).toBe('cfg-app');
    expect(setupCfgProject.runtime).toBe('>=3.10');
    expect(deps(setupCfgProject)).toEqual([
      ['setup-only', '*', 'dependencies'],
      ['shared', '>=2', 'dependencies'],
    ]);

    const pyproject = await scanRoot({
      'pyproject.toml': `[project]
name = "toml-app"
requires-python = ">=3.12"
dependencies = ["shared>=3", "toml-only"]
`,
      'setup.cfg': `[metadata]
name = cfg-app

[options]
python_requires = >=3.10
install_requires =
    shared>=2
    cfg-only
`,
      'setup.py': `from setuptools import setup

setup(
    name="setup-app",
    python_requires=">=3.8",
    install_requires=["shared<2", "setup-only"],
)
`,
    });
    expect(pyproject.name).toBe('toml-app');
    expect(pyproject.runtime).toBe('>=3.12');
    expect(deps(pyproject)).toEqual([
      ['cfg-only', '*', 'dependencies'],
      ['setup-only', '*', 'dependencies'],
      ['shared', '>=3', 'dependencies'],
      ['toml-only', '*', 'dependencies'],
    ]);
  });
});
