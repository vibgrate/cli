// A lockfile is the install. `--vulns` matches every resolved package, including
// ones that are not direct dependencies and ones in a directory with no package.json.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { scanNodeProjects } from '../src/core-open/scanners/node-scanner.js';
import { NpmCache } from '../src/core-open/scanners/npm-cache.js';
import { loadNpmLockIndex, type LockfileIo } from '../src/core-open/scanners/npm-lockfile.js';
import { collectVulnTargets, parseOsvAdvisory } from '../src/core-open/scanners/vulnerability-scanner.js';
import { pathExists, readJsonFile, readTextFile } from '../src/core-open/utils/fs.js';
import { Semaphore } from '../src/core-open/utils/semaphore.js';
import { runCoreScan } from '../src/core-open/index.js';

const diskLockIo: LockfileIo = {
  exists: pathExists,
  readText: readTextFile,
  readJson: readJsonFile,
};

async function projectsIn(dir: string) {
  const cache = new NpmCache(dir, new Semaphore(2), undefined, true);
  return scanNodeProjects(dir, cache);
}

const PNPM_V9 = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      express:
        specifier: 4.18.2
        version: 4.18.2
packages:
  express@4.18.2:
    resolution: {integrity: sha512-express}
  braces@3.0.2:
    resolution: {integrity: sha512-braces}
snapshots:
  express@4.18.2:
    dependencies:
      braces: 3.0.2
  braces@3.0.2: {}
`;

const V4 = 'CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:N/VI:N/VA:H/SC:N/SI:N/SA:N';
const V3 = 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H';

describe('pnpm lockfile vulnerability targets', () => {
  it('scans a lockfile-only directory and includes the transitive package', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'vg-lock-only-'));
    try {
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), PNPM_V9);
      const projects = await projectsIn(dir);
      expect(projects).toHaveLength(1);
      expect(projects[0]?.dependencies.map((row) => row.package)).toEqual(['express']);

      const index = await loadNpmLockIndex(dir, diskLockIo);
      expect(index?.source).toBe('pnpm');
      const targets = collectVulnTargets(projects, { lockGraphs: index ? [index.graph()] : [] });
      const names = targets.map((target) => `${target.package}@${target.version}`);
      expect(names).toContain('express@4.18.2');
      expect(names).toContain('braces@3.0.2');
      expect(targets.find((target) => target.package === 'braces')?.transitive).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still matches lockfile packages when a root package.json lists only the direct dependency', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'vg-lock-root-'));
    try {
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), PNPM_V9);
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { express: '4.18.2' } }),
      );
      const projects = await projectsIn(dir);
      expect(projects).toHaveLength(1);
      const index = await loadNpmLockIndex(dir, diskLockIo);
      const targets = collectVulnTargets(projects, { lockGraphs: index ? [index.graph()] : [] });
      expect(targets.map((target) => target.package)).toEqual(expect.arrayContaining(['express', 'braces']));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers the CVSS v4 score when the advisory also carries a v3.1 vector', () => {
    const advisory = parseOsvAdvisory(
      {
        id: 'GHSA-vfj7-8cjw-p6xm',
        severity: [
          { type: 'CVSS_V3', score: V3 },
          { type: 'CVSS_V4', score: V4 },
        ],
      },
      'braces',
    );
    expect(advisory.cvssVector).toBe(V4);
    expect(advisory.cvss).toBe(8.7);
  });
});

describe('empty scan', () => {
  it('does not write a scan artifact when nothing was found', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'vg-empty-scan-'));
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    try {
      const artifact = await runCoreScan(dir, {
        format: 'text',
        concurrency: 1,
        offline: true,
        quiet: false,
        noLocalArtifacts: false,
        vibgrateVersion: 'test',
      });
      expect(artifact.projects).toEqual([]);
      expect(fs.existsSync(path.join(dir, '.vibgrate', 'scan_result.json'))).toBe(false);
      expect(logs.join('\n')).toContain('No projects found. Nothing will be saved for upload.');
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
