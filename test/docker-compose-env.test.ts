import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { scanDocker } from '../src/core-open/scanners/docker-scanner.js';
import type { ProjectScan } from '../src/core-open/types.js';

async function writeProject(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vibgrate-compose-env-'));
  for (const [name, body] of Object.entries(files)) {
    const target = path.join(dir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, body);
  }
  return dir;
}

function imageRows(scan: ProjectScan | null): Array<{ package: string; currentSpec: string }> {
  return (scan?.dependencies ?? []).map((row) => ({
    package: row.package,
    currentSpec: row.currentSpec,
  }));
}

function expectNoEnvText(scan: ProjectScan | null): void {
  for (const row of scan?.dependencies ?? []) {
    for (const value of [row.package, row.currentSpec, row.resolvedVersion ?? '']) {
      expect(value).not.toContain('${');
      expect(value).not.toMatch(/\$[A-Za-z_]/);
    }
  }
}

describe('scanDocker Compose .env and ${VAR:-default} substitution', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it('uses ${POSTGRES_IMAGE:-postgres:16} inline default when no .env exists', async () => {
    const dir = await writeProject({
      'docker-compose.yml': [
        'services:',
        '  db:',
        '    image: ${POSTGRES_IMAGE:-postgres:16}',
        '',
      ].join('\n'),
    });
    dirs.push(dir);

    const scan = await scanDocker(dir, undefined, undefined, true);
    expect(imageRows(scan)).toEqual([{ package: 'library/postgres', currentSpec: '16' }]);
    expectNoEnvText(scan);
  });

  it('resolves $WEB_IMAGE from a sibling .env while keeping registry host', async () => {
    const dir = await writeProject({
      '.env': [
        '# Service images',
        'WEB_IMAGE=ghcr.io/org/web:1.2.3',
        'API_IMAGE="nginx:1.27" # inline comment',
        '',
      ].join('\n'),
      'compose.yaml': [
        'services:',
        '  web:',
        '    image: $WEB_IMAGE',
        '  proxy:',
        '    image: ${API_IMAGE}',
        '',
      ].join('\n'),
    });
    dirs.push(dir);

    const scan = await scanDocker(dir, undefined, undefined, true);
    expect(imageRows(scan)).toEqual([
      { package: 'ghcr.io/org/web', currentSpec: '1.2.3' },
      { package: 'library/nginx', currentSpec: '1.27' },
    ]);
    expectNoEnvText(scan);
  });

  it('omits unresolved ${MISSING} with no default and keeps plain image: nginx:1.27 unchanged', async () => {
    const dir = await writeProject({
      'docker-compose.yml': [
        'services:',
        '  missing:',
        '    image: ${MISSING}',
        '  bare:',
        '    image: $ALSO_MISSING',
        '  web:',
        '    image: nginx:1.27',
        '',
      ].join('\n'),
    });
    dirs.push(dir);

    const scan = await scanDocker(dir, undefined, undefined, true);
    expect(imageRows(scan)).toEqual([{ package: 'library/nginx', currentSpec: '1.27' }]);
    expectNoEnvText(scan);
  });

  it('resolves a .env value that refers to another .env value', async () => {
    const dir = await writeProject({
      '.env': ['BASE=redis', 'REDIS_IMAGE=${BASE}:7.2', ''].join('\n'),
      'docker-compose.yml': ['services:', '  cache:', '    image: ${REDIS_IMAGE}', ''].join('\n'),
    });
    dirs.push(dir);

    const scan = await scanDocker(dir, undefined, undefined, true);
    expect(imageRows(scan)).toEqual([{ package: 'library/redis', currentSpec: '7.2' }]);
  });

  it('drops a self-referencing .env value instead of expanding it without bound', async () => {
    // Before the length cap, `A=$A$A…` doubled on every pass and exhausted the heap.
    const dir = await writeProject({
      '.env': [`A=${'$A'.repeat(20)}`, `LONG=${'x'.repeat(600)}`, ''].join('\n'),
      'docker-compose.yml': [
        'services:',
        '  loop:',
        '    image: ${A}',
        '  long:',
        '    image: ${LONG}',
        '  web:',
        '    image: nginx:1.27',
        '',
      ].join('\n'),
    });
    dirs.push(dir);

    const scan = await scanDocker(dir, undefined, undefined, true);
    expect(imageRows(scan)).toEqual([{ package: 'library/nginx', currentSpec: '1.27' }]);
  });

  it('ignores a symlinked .env so a scan never reads env values from outside the project', async () => {
    const outside = await writeProject({ 'secrets.env': 'SECRET_IMAGE=leaked-secret-value\n' });
    dirs.push(outside);
    const dir = await writeProject({
      'docker-compose.yml': [
        'services:',
        '  app:',
        '    image: ${SECRET_IMAGE}',
        '  web:',
        '    image: nginx:1.27',
        '',
      ].join('\n'),
    });
    dirs.push(dir);
    await fs.symlink(path.join(outside, 'secrets.env'), path.join(dir, '.env'));

    const scan = await scanDocker(dir, undefined, undefined, true);
    expect(imageRows(scan)).toEqual([{ package: 'library/nginx', currentSpec: '1.27' }]);
    expect(JSON.stringify(scan)).not.toContain('leaked-secret-value');
  });
});
