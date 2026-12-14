import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// Runs the Action's real "Run Vibgrate scan" script from action.yml with a stub
// `docker` on PATH, so default output path resolution by format is tested as shipped, offline.

interface ActionSpec {
  inputs: Record<string, { description?: string; default?: string }>;
  runs: { steps: Array<{ id?: string; name?: string; run?: string; with?: Record<string, string> }> };
}

const actionPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../action.yml');
const action = parse(readFileSync(actionPath, 'utf8')) as ActionSpec;
const scanScript = action.runs.steps.find((step) => step.id === 'scan')?.run ?? '';
const uploadSarifStep = action.runs.steps.find((step) => step.name === 'Upload SARIF to code scanning');

const work = mkdtempSync(path.join(tmpdir(), 'vibgrate-action-output-'));
const dockerArgsFile = path.join(work, 'docker-args');
const githubOutputFile = path.join(work, 'github-output');
writeFileSync(path.join(work, 'docker'), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${dockerArgsFile}"\n`);
chmodSync(path.join(work, 'docker'), 0o755);

afterAll(() => rmSync(work, { recursive: true, force: true }));

function runScan(format: string, output: string) {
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
      INPUT_FORMAT: format,
      INPUT_OUTPUT: output,
      INPUT_FAIL_ON: '',
      INPUT_MAX_SCORE: '',
      INPUT_FAIL_ON_EPSS: '',
      INPUT_BASELINE: '',
      INPUT_MAX_WORSENING: '',
      INPUT_SUMMARY: 'vibgrate-summary.json',
      INPUT_VULNS: 'false',
      INPUT_ARGS: '',
      VIBGRATE_DSN: '',
    },
  });
  const dockerArgs = existsSync(dockerArgsFile) ? readFileSync(dockerArgsFile, 'utf8').split('\n') : null;
  const stepOutputs = Object.fromEntries(
    readFileSync(githubOutputFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  return { status: result.status, stdout: result.stdout, dockerArgs, stepOutputs };
}

function outArg(dockerArgs: string[] | null): string | undefined {
  const at = dockerArgs?.indexOf('--out') ?? -1;
  return at === -1 ? undefined : dockerArgs?.[at + 1];
}

describe('GitHub Action default output path', () => {
  it('documents the format-matching defaults in action.yml and feeds upload-sarif from scan output', () => {
    expect(action.inputs.format.default).toBe('sarif');
    expect(action.inputs.output.default).toBe('');
    const desc = action.inputs.output.description ?? '';
    expect(desc).toContain('vibgrate.sarif');
    expect(desc).toContain('vibgrate.json');
    expect(desc).toContain('vibgrate.md');
    expect(desc).toContain('vibgrate.txt');
    expect(uploadSarifStep?.with?.sarif_file).toBe('${{ steps.scan.outputs.output-file }}');
  });

  it.each([
    [action.inputs.format.default ?? 'sarif', action.inputs.output.default ?? '', 'vibgrate.sarif'],
    ['sarif', '', 'vibgrate.sarif'],
    ['json', '', 'vibgrate.json'],
    ['md', '', 'vibgrate.md'],
    ['text', '', 'vibgrate.txt'],
    ['json', '   ', 'vibgrate.json'],
  ])('uses default output for format %j when output is %j -> %j', (format, output, expectedOut) => {
    const { status, dockerArgs, stepOutputs } = runScan(format, output);
    expect(status).toBe(0);
    expect(outArg(dockerArgs)).toBe(expectedOut);
    expect(stepOutputs['output-file']).toBe(expectedOut);
  });

  it.each([
    ['json', 'vibgrate.sarif'],
    ['md', 'reports/drift.out'],
    ['sarif', 'custom-scan.sarif'],
  ])('preserves explicit output for format %j when output is %j', (format, explicitOutput) => {
    const { status, dockerArgs, stepOutputs } = runScan(format, explicitOutput);
    expect(status).toBe(0);
    expect(outArg(dockerArgs)).toBe(explicitOutput);
    expect(stepOutputs['output-file']).toBe(explicitOutput);
  });

  it.each(['xml', 'csv', ''])('fails before running docker when format is unknown (%j) and output is unset', (format) => {
    const { status, stdout, dockerArgs } = runScan(format, '');
    expect(status).toBe(1);
    expect(stdout).toContain(`::error::format must be one of sarif, json, md, text (got '${format}').`);
    expect(dockerArgs).toBeNull();
  });
});
