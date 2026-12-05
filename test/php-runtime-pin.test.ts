/**
 * When composer.json declares neither require.php nor config.platform.php, the
 * PHP runtime comes from phpenv's .php-version, then asdf's .tool-versions (#710).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ComposerCache } from '../src/core-open/scanners/composer-cache.js';
import {
  phpVersionFromPhpVersionFile,
  phpVersionFromToolVersions,
  scanPhpProjects,
} from '../src/core-open/scanners/php-scanner.js';
import type { RuntimeCatalog } from '../src/core-open/runtimes/types.js';
import { FileCache } from '../src/core-open/utils/fs.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';

const catalog: RuntimeCatalog = {
  generatedAt: '2020-01-01T00:00:00.000Z',
  source: 'endoflife.date',
  products: {
    php: {
      product: 'php',
      cycles: [
        { cycle: '8.2', releaseDate: '2019-01-01', eol: false },
        { cycle: '8.5', releaseDate: '2019-01-01', eol: false },
      ],
    },
  },
};

const NO_RUNTIME = { name: 'acme/app', require: { 'laravel/framework': '^11.0' } };

describe('PHP runtime pin files (#710)', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    roots.length = 0;
  });

  function writeProject(files: Record<string, string>, composer: unknown = NO_RUNTIME): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-php-pin-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'composer.json'), `${JSON.stringify(composer, null, 2)}\n`);
    for (const [name, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), body);
    }
    return root;
  }

  it('reads the first version token and skips non-version values', () => {
    expect(phpVersionFromPhpVersionFile('\n# phpenv\r\n8.3.12\r\n')).toBe('8.3.12');
    expect(phpVersionFromPhpVersionFile('\uFEFFv8.3\n')).toBe('8.3');
    expect(phpVersionFromPhpVersionFile('8.4.0RC1\n')).toBe('8.4.0RC1');
    expect(phpVersionFromPhpVersionFile('system\n8.3.12\n')).toBeUndefined();
    expect(phpVersionFromPhpVersionFile('8\n')).toBeUndefined();
    expect(phpVersionFromToolVersions('nodejs 22.11.0\nphp 8.3.12 8.2.20\n')).toBe('8.3.12');
    expect(phpVersionFromToolVersions('php system\n')).toBeUndefined();
    expect(phpVersionFromToolVersions('php system\nphp 8.2.20 # fallback\n')).toBe('8.2.20');
  });

  for (const cached of [false, true]) {
    describe(cached ? 'with FileCache' : 'without FileCache', () => {
      async function scan(root: string) {
        const composerCache = new ComposerCache(new Semaphore(1), undefined, true);
        const fileCache = cached ? new FileCache() : undefined;
        const [project] = await scanPhpProjects(root, composerCache, fileCache, undefined, catalog);
        return project;
      }

      it('reports the runtime from .php-version alone', async () => {
        const project = await scan(writeProject({ '.php-version': '8.3.12\n' }));
        expect(project?.runtime).toBe('8.3');
        expect(project?.runtimeLatest).toBe('8.5');
        expect(project?.runtimeMajorsBehind).toBe(2);
      });

      it('reports the runtime from a .tool-versions php entry alone', async () => {
        const project = await scan(writeProject({ '.tool-versions': 'nodejs 22.11.0\nphp 8.3.12\n' }));
        expect(project?.runtime).toBe('8.3');
        expect(project?.runtimeMajorsBehind).toBe(2);
      });

      it('prefers .php-version over .tool-versions', async () => {
        const project = await scan(
          writeProject({ '.php-version': '8.3.12\n', '.tool-versions': 'php 8.2.20\n' }),
        );
        expect(project?.runtime).toBe('8.3');
      });

      it('keeps require.php ahead of the pin files', async () => {
        const project = await scan(
          writeProject(
            { '.php-version': '8.3.12\n', '.tool-versions': 'php 8.3.12\n' },
            { name: 'acme/app', require: { php: '^8.1', 'laravel/framework': '^11.0' } },
          ),
        );
        expect(project?.runtime).toBe('8.1');
      });

      it('keeps config.platform.php ahead of the pin files when require.php is missing', async () => {
        const project = await scan(
          writeProject(
            { '.php-version': '8.3.12\n', '.tool-versions': 'php 8.3.12\n' },
            { ...NO_RUNTIME, config: { platform: { php: '8.2.15' } } },
          ),
        );
        expect(project?.runtime).toBe('8.2');
      });

      it('ignores comments and blank lines in both files', async () => {
        const fromPhpVersion = await scan(writeProject({ '.php-version': '# phpenv\n\n8.3.12 # local\n' }));
        expect(fromPhpVersion?.runtime).toBe('8.3');
        const fromToolVersions = await scan(
          writeProject({ '.tool-versions': '# asdf\n\nphp 8.2.20 # pinned\n' }),
        );
        expect(fromToolVersions?.runtime).toBe('8.2');
      });

      it('reports no runtime from a system entry', async () => {
        const fromPhpVersion = await scan(writeProject({ '.php-version': 'system\n' }));
        expect(fromPhpVersion?.runtime).toBeUndefined();
        expect(fromPhpVersion?.runtimeMajorsBehind).toBeUndefined();
        const fromToolVersions = await scan(writeProject({ '.tool-versions': 'php system\n' }));
        expect(fromToolVersions?.runtime).toBeUndefined();
      });

      it('uses .tool-versions when .php-version holds no version', async () => {
        const project = await scan(
          writeProject({ '.php-version': 'system\n', '.tool-versions': 'php 8.2.20\n' }),
        );
        expect(project?.runtime).toBe('8.2');
      });
    });
  }
});
