import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The vendored embedder extracts a gzip model archive with
 * `tar.x({ file, cwd })`. tar 8.1.0 is the direct optional range because
 * 7.5.24 is the last 7.x and still carries the December 2026 highs.
 * This test is the call the embedder makes, against the tar this package installs.
 */
describe('tar extract contract for the vendored embedder', () => {
  it('extracts a .tar.gz via tar.x({ file, cwd })', async () => {
    const loaded = await import('tar');
    const tar = (loaded as { x?: unknown; default?: { x?: unknown } }).x
      ? loaded
      : (loaded as { default?: { x?: unknown } }).default;
    const extract = (tar as { x?: (opts: { file: string; cwd: string }) => Promise<void> }).x;
    expect(typeof extract).toBe('function');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-tar8-'));
    const src = path.join(dir, 'src');
    const out = path.join(dir, 'out');
    fs.mkdirSync(path.join(src, 'model'), { recursive: true });
    fs.writeFileSync(path.join(src, 'model', 'weights.txt'), 'hello');
    const archive = path.join(dir, 'model.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', src, 'model']);
    fs.mkdirSync(out);
    await extract!({ file: archive, cwd: out });
    expect(fs.readFileSync(path.join(out, 'model', 'weights.txt'), 'utf8')).toBe('hello');
  });
});
