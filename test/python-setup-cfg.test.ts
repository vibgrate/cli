/**
 * `install_requires` in setup.cfg: a same-line value (one requirement or a
 * comma-separated list), a same-line value with indented continuation lines,
 * and the indented-only form.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PyPICache } from '../src/core-open/scanners/pypi-cache.js';
import { scanPythonProjects } from '../src/core-open/scanners/python-scanner.js';
import { FileCache } from '../src/core-open/utils/fs.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';

describe('setup.cfg install_requires', () => {
  let root: string;

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function packagesFor(options: string[], cached: boolean): Promise<[string, string][]> {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-setup-cfg-'));
    fs.writeFileSync(path.join(root, 'setup.cfg'), [
      '[metadata]',
      'name = demo',
      '',
      '[options]',
      ...options,
      '',
    ].join('\n'));
    const cache = cached ? new FileCache() : undefined;
    const pypi = new PyPICache(new Semaphore(1), undefined, true);
    const projects = await scanPythonProjects(root, pypi, cache);
    expect(projects).toHaveLength(1);
    return projects[0]!.dependencies
      .map((dep): [string, string] => [dep.package, dep.currentSpec])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }

  for (const cached of [false, true]) {
    describe(cached ? 'with FileCache' : 'without FileCache', () => {
      it('reads a single requirement on the same line as the key', async () => {
        expect(await packagesFor(['install_requires = requests>=2.31'], cached)).toEqual([
          ['requests', '>=2.31'],
        ]);
      });

      it('reads every package in a comma-separated same-line list', async () => {
        expect(await packagesFor(['install_requires = requests>=2.31, flask>=3.0'], cached)).toEqual([
          ['flask', '>=3.0'],
          ['requests', '>=2.31'],
        ]);
      });

      it('keeps commas inside one specifier and inside extras', async () => {
        expect(await packagesFor(['install_requires = flask>=3.0,<4, uvicorn[standard,watch]>=0.30'], cached)).toEqual([
          ['flask', '>=3.0,<4'],
          ['uvicorn', '>=0.30'],
        ]);
      });

      it('reads a same-line value followed by indented continuation lines', async () => {
        expect(await packagesFor([
          'install_requires = requests>=2.31',
          '    flask>=3.0',
          '    click==8.1.7',
        ], cached)).toEqual([
          ['click', '==8.1.7'],
          ['flask', '>=3.0'],
          ['requests', '>=2.31'],
        ]);
      });

      it('still reads the indented-only form', async () => {
        expect(await packagesFor([
          'install_requires =',
          '    requests>=2.31',
          '    flask>=3.0',
        ], cached)).toEqual([
          ['flask', '>=3.0'],
          ['requests', '>=2.31'],
        ]);
      });

      it('stops a same-line value at an unindented key after a blank line', async () => {
        expect(await packagesFor([
          'install_requires = requests>=2.31',
          '',
          'python_requires = >=3.10',
        ], cached)).toEqual([
          ['requests', '>=2.31'],
        ]);
      });

      it('stops an indented-only value at an unindented key after a blank line', async () => {
        expect(await packagesFor([
          'install_requires =',
          '    requests>=2.31',
          '',
          'python_requires = >=3.10',
        ], cached)).toEqual([
          ['requests', '>=2.31'],
        ]);
      });

      it('leaves python_requires in the same section alone', async () => {
        expect(await packagesFor([
          'python_requires = >=3.10',
          'install_requires = requests>=2.31',
        ], cached)).toEqual([
          ['requests', '>=2.31'],
        ]);
      });
    });
  }
});
