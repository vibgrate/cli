// A saved login is not permission to upload. `vg scan` sends results only
// when the command was asked to: `--push`, or `push: true` in the project config.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { scanCommand } from '../src/reporting/commands/scan.js';

const DSN = 'vibgrate+https://keyid1234:secret5678@us.ingest.vibgrate.com/ws-test';

describe('scan does not upload from a stored login alone', () => {
  let dir: string;
  let creds: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let fetchCalls: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(tmpdir(), 'vg-upload-optin-'));
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 't', version: '1.0.0', dependencies: {} }),
    );
    creds = path.join(dir, 'credentials.json');
    fs.writeFileSync(creds, JSON.stringify({ dsn: DSN, savedAt: '2026-01-01T00:00:00.000Z' }));
    vi.stubEnv('VIBGRATE_CREDENTIALS', creds);
    vi.stubEnv('VIBGRATE_DSN', '');
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code}) called`);
    }) as never);
    fetchCalls = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
      const u = String(url);
      fetchCalls.push(u);
      if (u.includes('registry.npmjs.org')) return new Response(null, { status: 200 });
      return new Response(JSON.stringify({ status: 'ok', scans: { allowed: true } }), { status: 200 });
    }));
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function output(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].flat().join('\n');
  }

  async function run(extra: string[] = []): Promise<void> {
    await scanCommand.parseAsync(
      [dir, '--no-graph', '--no-local-artifacts', '--no-daemon', '--quiet', ...extra],
      { from: 'user' },
    );
  }

  it('makes no network upload when the host is logged in and --push is absent', async () => {
    await run();
    expect(fetchCalls.filter((url) => url.includes('ingest.vibgrate.com'))).toEqual([]);
    expect(output()).not.toContain('Uploading scan results');
  });

  it('uploads when --push is set and says which host', async () => {
    await run(['--push']);
    expect(fetchCalls.some((url) => url.includes('us.ingest.vibgrate.com'))).toBe(true);
    expect(output()).toContain('Uploading scan results to https://us.ingest.vibgrate.com');
  });

  it('uploads when the project config sets push: true', async () => {
    fs.writeFileSync(path.join(dir, 'vibgrate.config.json'), JSON.stringify({ push: true }));
    await run();
    expect(fetchCalls.some((url) => url.includes('us.ingest.vibgrate.com'))).toBe(true);
    expect(output()).toContain('Uploading scan results to https://us.ingest.vibgrate.com');
  });
});
