import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface ActionSpec {
  inputs: Record<string, { description?: string; default?: string }>;
  runs: { steps: Array<{ id?: string; name?: string; run?: string }> };
}

const actionPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../action.yml');
const action = parse(readFileSync(actionPath, 'utf8')) as ActionSpec;
const scanScript = action.runs.steps.find((step) => step.id === 'scan')?.run ?? '';

const work = mkdtempSync(path.join(tmpdir(), 'vibgrate-action-junit-'));
const dockerArgsFile = path.join(work, 'docker-args');
const githubOutputFile = path.join(work, 'github-output');
writeFileSync(
  path.join(work, 'docker'),
  `#!/usr/bin/env bash
if [[ " $* " == *" scan --help " ]]; then
  printf '%s\\n' '--summary-out --junit'
else
  printf '%s\\n' "$@" > "${dockerArgsFile}"
fi
`,
);
chmodSync(path.join(work, 'docker'), 0o755);

afterAll(() => rmSync(work, { recursive: true, force: true }));

function runScan(junit: string, output: string) {
  rmSync(dockerArgsFile, { force: true });
  writeFileSync(githubOutputFile, '');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', scanScript], {
    cwd: work,
    encoding: 'utf8',
    env: {
      PATH: `${work}:${process.env.PATH ?? ''}`,
      GITHUB_OUTPUT: githubOutputFile,
      IMAGE: 'ghcr.io/vibgrate/cli',
      INPUT_TAG: 'test',
      INPUT_PATH: '.',
      INPUT_FORMAT: 'sarif',
      INPUT_OUTPUT: output,
      INPUT_FAIL_ON: '',
      INPUT_MAX_SCORE: '',
      INPUT_FAIL_ON_EPSS: '',
      INPUT_BASELINE: '',
      INPUT_MAX_WORSENING: '',
      INPUT_SUMMARY: 'vibgrate-summary.json',
      INPUT_JUNIT: junit,
      INPUT_VULNS: 'false',
      INPUT_ARGS: '',
      VIBGRATE_DSN: '',
    },
  });
  const dockerArgs = existsSync(dockerArgsFile) ? readFileSync(dockerArgsFile, 'utf8').split('\n') : null;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, dockerArgs };
}

describe('GitHub Action JUnit output', () => {
  it('has an empty default and documents the --junit mapping without changing output defaults', () => {
    expect(action.inputs.junit.default).toBe('');
    expect(action.inputs.junit.description).toContain('--junit');
    expect(action.inputs.output.default).toBe('');
  });

  it('passes --junit when the input is set', () => {
    const { status, stderr, dockerArgs } = runScan('reports/junit.xml', '');
    const at = dockerArgs?.indexOf('--junit') ?? -1;
    expect(status, stderr).toBe(0);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(dockerArgs?.[at + 1]).toBe('reports/junit.xml');
  });

  it('omits --junit when the input is empty', () => {
    const { status, stderr, dockerArgs } = runScan('', '');
    expect(status, stderr).toBe(0);
    expect(dockerArgs?.includes('--junit')).toBe(false);
  });

  it('rejects a JUnit path that equals the output path', () => {
    const { status, stdout, dockerArgs } = runScan('report.sarif', 'report.sarif');
    expect(status).toBe(1);
    expect(stdout).toContain('--junit and --out must be different files.');
    expect(dockerArgs).toBeNull();
  });

  it('normalizes a leading ./ when comparing JUnit and output paths', () => {
    const { status, stdout, dockerArgs } = runScan('./report.sarif', 'report.sarif');
    expect(status).toBe(1);
    expect(stdout).toContain('--junit and --out must be different files.');
    expect(dockerArgs).toBeNull();
  });

  it('rejects a JUnit path equal to the default output when output is empty', () => {
    const { status, stdout, dockerArgs } = runScan('vibgrate.sarif', '');
    expect(status).toBe(1);
    expect(stdout).toContain('--junit and --out must be different files.');
    expect(dockerArgs).toBeNull();
  });
});
