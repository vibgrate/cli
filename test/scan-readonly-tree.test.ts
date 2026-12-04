// A scan reads the tree. Refreshing assistant instruction files is `vg install --refresh`.
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { scanCommand } from '../src/reporting/commands/scan.js';

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

describe('vg scan leaves tracked files unchanged', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not rewrite a tracked instruction block', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'vg-scan-readonly-'));
    dirs.push(dir);
    const block = `<!-- vg:begin -->
<!-- vg:v3 · managed by \`vg install\` — auto-refreshed when these instructions evolve; remove this line to opt out -->
## Code navigation (vg)

This repo is small enough that searching files directly is fine.
\`vg impact <name> --client=codex\`
<!-- vg:end -->
`;
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), `# Project\n\n${block}`);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0' }));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', 'AGENTS.md', 'package.json');
    git(dir, 'commit', '-q', '-m', 'init');

    vi.stubEnv('VIBGRATE_DSN', '');
    vi.stubEnv('VIBGRATE_CREDENTIALS', path.join(dir, 'no-such-credentials.json'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await scanCommand.parseAsync(
      [dir, '--offline', '--no-graph', '--no-local-artifacts', '--no-daemon', '--quiet'],
      { from: 'user' },
    );

    const diff = git(dir, 'status', '--porcelain').trim();
    const modified = diff.split('\n').filter((line) => line && !line.startsWith('??'));
    expect(modified).toEqual([]);
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')).toContain('vg:v3');
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')).toContain('--client=codex');
  });
});
