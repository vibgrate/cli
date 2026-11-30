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
});
