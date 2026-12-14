import { describe, it, expect, afterEach } from 'vitest';
import { scanNodeProjects } from '../src/core-open/scanners/node-scanner.js';
import { NpmCache } from '../src/core-open/scanners/npm-cache.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';
import { makeProject, cleanup } from './helpers.js';

/**
 * pnpm catalogs (`catalog:` / `catalog:<name>` in package.json, ranges in
 * the root pnpm-workspace.yaml). The written spec stays on the row; drift
 * and the lockfile use the resolved range. A missing entry stays visible.
 */
const WORKSPACE = [
  'packages:',
  '  - "packages/*"',
  'catalog:',
  '  react: ^18.3.1',
  '  react-dom: ^18.3.1',
  '  "string-width-cjs": "npm:string-width@^4.2.0"',
  'catalogs:',
  '  legacy:',
  '    react: ^17.0.2',
  '',
].join('\n');

const dirs: string[] = [];

function project(files: Record<string, string>): string {
  const dir = makeProject(files);
  dirs.push(dir);
  return dir;
}

function cache(root: string): NpmCache {
  return new NpmCache(root, new Semaphore(4), {
    npm: {
      react: { latest: '19.0.0', versions: ['17.0.2', '18.2.0', '18.3.1', '19.0.0'] },
      'react-dom': { latest: '19.0.0', versions: ['17.0.2', '18.3.1', '19.0.0'] },
      'string-width': { latest: '5.1.0', versions: ['4.2.0', '4.2.3', '5.1.0'] },
      ms: { latest: '2.1.3', versions: ['2.1.3'] },
    },
  }, true);
}

afterEach(() => {
  while (dirs.length) cleanup(dirs.pop()!);
});

describe('pnpm catalog: protocol', () => {
  it('resolves catalog: and catalog:default from the default catalog', async () => {
    const root = project({
      'pnpm-workspace.yaml': WORKSPACE,
      'package.json': JSON.stringify({
        name: 'catalog-default',
        dependencies: { react: 'catalog:', 'react-dom': 'catalog:default' },
      }),
    });

    const result = await scanNodeProjects(root, cache(root));
    const react = result[0]!.dependencies.find((d) => d.package === 'react')!;
    const reactDom = result[0]!.dependencies.find((d) => d.package === 'react-dom')!;
    expect(react.currentSpec).toBe('catalog:');
    expect(react.resolvedVersion).toBe('18.3.1');
    expect(react.latestSatisfying).toBe('18.3.1');
    expect(react.latestStable).toBe('19.0.0');
    expect(react.drift).toBe('major-behind');
    expect(react.registryPackage).toBeUndefined();
    expect(reactDom.currentSpec).toBe('catalog:default');
    expect(reactDom.resolvedVersion).toBe('18.3.1');
    expect(reactDom.latestSatisfying).toBe('18.3.1');
    expect(result[0]!.frameworks.map((f) => f.name)).toEqual(expect.arrayContaining(['React', 'React DOM']));
  });

  it('resolves catalog:legacy from the named catalog', async () => {
    const root = project({
      'pnpm-workspace.yaml': WORKSPACE,
      'package.json': JSON.stringify({
        name: 'catalog-legacy',
        dependencies: { react: 'catalog:legacy' },
      }),
    });

    const result = await scanNodeProjects(root, cache(root));
    const react = result[0]!.dependencies.find((d) => d.package === 'react')!;
    expect(react.currentSpec).toBe('catalog:legacy');
    expect(react.resolvedVersion).toBe('17.0.2');
    expect(react.latestSatisfying).toBe('17.0.2');
    expect(react.latestStable).toBe('19.0.0');
    expect(react.drift).toBe('major-behind');
    expect(react.majorsBehind).toBe(2);
  });

  it('keeps a row when the catalog entry is missing', async () => {
    const root = project({
      'pnpm-workspace.yaml': WORKSPACE,
      'package.json': JSON.stringify({
        name: 'catalog-missing',
        dependencies: { 'left-pad': 'catalog:', ms: '2.1.3' },
      }),
    });

    const result = await scanNodeProjects(root, cache(root));
    const deps = result[0]!.dependencies;
    expect(deps.map((d) => d.package).sort()).toEqual(['left-pad', 'ms']);
    const missing = deps.find((d) => d.package === 'left-pad')!;
    expect(missing.currentSpec).toBe('catalog:');
    expect(missing.resolvedVersion).toBeNull();
    expect(missing.latestStable).toBeNull();
    expect(missing.majorsBehind).toBeNull();
    expect(missing.drift).toBe('unknown');
    expect(result[0]!.dependencyAgeBuckets.unknown).toBe(1);
    const ms = deps.find((d) => d.package === 'ms')!;
    expect(ms.resolvedVersion).toBe('2.1.3');
    expect(ms.drift).toBe('current');
  });

  it('reads the default catalog from catalogs.default', async () => {
    const root = project({
      'pnpm-workspace.yaml': ['catalogs:', '  default:', '    react: ^18.3.1', ''].join('\n'),
      'package.json': JSON.stringify({ name: 'catalogs-default', dependencies: { react: 'catalog:' } }),
    });

    const result = await scanNodeProjects(root, cache(root));
    const react = result[0]!.dependencies.find((d) => d.package === 'react')!;
    expect(react.currentSpec).toBe('catalog:');
    expect(react.resolvedVersion).toBe('18.3.1');
  });

  it('uses the resolved catalog range for lockfile lookup', async () => {
    const root = project({
      'pnpm-workspace.yaml': ['catalog:', '  react: ^18.0.0', ''].join('\n'),
      'package.json': JSON.stringify({ name: 'catalog-lock', dependencies: { react: 'catalog:' } }),
      // The spec key is the resolved range. A later entry would win a name-only
      // fallback, so this fails if the lock is queried with the raw catalog: text.
      'yarn.lock': [
        'react@^18.0.0:',
        '  version "18.2.0"',
        '',
        'react@^18.3.1:',
        '  version "18.3.1"',
        '',
      ].join('\n'),
    });

    const result = await scanNodeProjects(root, cache(root));
    const react = result[0]!.dependencies.find((d) => d.package === 'react')!;
    expect(react.currentSpec).toBe('catalog:');
    expect(react.resolvedVersion).toBe('18.2.0');
    expect(react.latestSatisfying).toBe('18.3.1');
  });

  it('scores an npm alias stored in the default catalog', async () => {
    const root = project({
      'pnpm-workspace.yaml': WORKSPACE,
      'package.json': JSON.stringify({
        name: 'catalog-alias',
        dependencies: { 'string-width-cjs': 'catalog:' },
      }),
    });

    const result = await scanNodeProjects(root, cache(root));
    const alias = result[0]!.dependencies.find((d) => d.package === 'string-width-cjs')!;
    expect(alias.currentSpec).toBe('catalog:');
    expect(alias.registryPackage).toBe('string-width');
    expect(alias.resolvedVersion).toBe('4.2.3');
    expect(alias.latestSatisfying).toBe('4.2.3');
    expect(alias.latestStable).toBe('5.1.0');
    expect(alias.drift).toBe('major-behind');
  });

  it('resolves catalog: in a nested package from the root workspace file', async () => {
    const root = project({
      'pnpm-workspace.yaml': WORKSPACE,
      'package.json': JSON.stringify({ name: 'root' }),
      'packages/app/package.json': JSON.stringify({
        name: 'app',
        dependencies: { react: 'catalog:legacy' },
      }),
    });

    const result = await scanNodeProjects(root, cache(root));
    const app = result.find((p) => p.name === 'app')!;
    const react = app.dependencies.find((d) => d.package === 'react')!;
    expect(react.currentSpec).toBe('catalog:legacy');
    expect(react.resolvedVersion).toBe('17.0.2');
  });
});
