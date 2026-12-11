import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Command } from 'commander';
import { gitHistoryAvailable, fileCommits } from '../src/core-open/utils/git-history.js';
import { buildVersionTimelines, parseMixLock } from '../src/core-open/utils/version-timeline.js';
import { registerBisect } from '../src/commands/bisect.js';
import { registerWhy } from '../src/commands/why.js';

// Smoke test for the vendored git-history module. The authoritative unit suite
// lives in @vibgrate/core-open (src/utils/git-history.test.ts); this guards the
// copy that actually ships in @vibgrate/cli so a bad vendor can't slip through.

function gitInstalled(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_GIT = gitInstalled();
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[], date?: string): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: { ...process.env, ...IDENTITY, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) },
  });
}

async function commit(dir: string, file: string, content: string, message: string, date: string): Promise<void> {
  await fs.writeFile(path.join(dir, file), content);
  git(dir, ['add', file]);
  git(dir, ['commit', '-m', message], date);
}

function npmLock(deps: Record<string, string>): string {
  const packages: Record<string, unknown> = { '': { name: 'fixture' } };
  for (const [name, version] of Object.entries(deps)) packages[`node_modules/${name}`] = { version };
  return JSON.stringify({ lockfileVersion: 3, packages });
}

/** One `:hex` entry as Mix writes it: a quoted key with a colon. */
function mixEntry(key: string, pkg: string, version: string): string {
  return `  "${key}": {:hex, :${pkg}, "${version}", "0123abcd", [:mix], [], "hexpm", "4567cdef"},`;
}

function mixLock(entries: string[]): string {
  return `%{\n${entries.join('\n')}\n}\n`;
}

describe.skipIf(!HAS_GIT)('vendored git-history (shipped copy)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'vg-vendored-githist-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('degrades gracefully outside a repo', async () => {
    expect(await gitHistoryAvailable(dir)).toBe(false);
    expect(await buildVersionTimelines(dir)).toBeNull();
  });

  it('builds an npm version timeline with commit attribution', async () => {
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    await commit(dir, 'package-lock.json', npmLock({ lodash: '4.17.20' }), 'add lodash', '2021-01-01T00:00:00Z');
    await commit(dir, 'package-lock.json', npmLock({ lodash: '4.17.21' }), 'bump lodash', '2021-02-01T00:00:00Z');

    expect((await fileCommits(dir, 'package-lock.json')).map((c) => c.subject)).toEqual(['add lodash', 'bump lodash']);

    const timelines = await buildVersionTimelines(dir);
    const lodash = timelines?.ecosystems[0].packages.find((p) => p.name === 'lodash');
    expect(lodash?.changes.map((c) => c.version)).toEqual(['4.17.20', '4.17.21']);
    expect(lodash?.changes[0].commit.authorName).toBe('Test');
  });
});

// Every lockfile the timeline replays, written the way its tool writes it and
// bumped once. `vg why`, `vg bisect` and attribution all read these timelines.
const LOCKFILES: Array<{
  label: string;
  file: string;
  ecosystem: string;
  name: string;
  from: string;
  to: string;
  write: (version: string) => string;
}> = [
  {
    label: 'package-lock.json',
    file: 'package-lock.json',
    ecosystem: 'npm',
    name: 'lodash',
    from: '4.17.20',
    to: '4.17.21',
    write: (v) => npmLock({ lodash: v }),
  },
  {
    label: 'npm-shrinkwrap.json',
    file: 'npm-shrinkwrap.json',
    ecosystem: 'npm',
    name: 'lodash',
    from: '4.17.20',
    to: '4.17.21',
    write: (v) => npmLock({ lodash: v }),
  },
  {
    label: 'pnpm-lock.yaml',
    file: 'pnpm-lock.yaml',
    ecosystem: 'npm',
    name: 'lodash',
    from: '4.17.20',
    to: '4.17.21',
    write: (v) =>
      `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      lodash:\n        specifier: ^4.17.20\n        version: ${v}\n\n` +
      `packages:\n\n  lodash@${v}:\n    resolution: {integrity: sha512-0123}\n\nsnapshots:\n\n  lodash@${v}: {}\n`,
  },
  {
    label: 'yarn.lock',
    file: 'yarn.lock',
    ecosystem: 'npm',
    name: 'lodash',
    from: '4.17.20',
    to: '4.17.21',
    write: (v) =>
      `# yarn lockfile v1\n\n\nlodash@^4.17.20:\n  version "${v}"\n` +
      `  resolved "https://registry.yarnpkg.com/lodash/-/lodash-${v}.tgz"\n  integrity sha512-0123\n`,
  },
  {
    label: 'poetry.lock',
    file: 'poetry.lock',
    ecosystem: 'pypi',
    name: 'requests',
    from: '2.31.0',
    to: '2.32.3',
    write: (v) =>
      `[[package]]\nname = "requests"\nversion = "${v}"\noptional = false\npython-versions = ">=3.8"\n\n` +
      `[metadata]\nlock-version = "2.0"\npython-versions = "^3.11"\ncontent-hash = "0123"\n`,
  },
  {
    label: 'Pipfile.lock',
    file: 'Pipfile.lock',
    ecosystem: 'pypi',
    name: 'requests',
    from: '2.31.0',
    to: '2.32.3',
    write: (v) =>
      JSON.stringify({
        _meta: { 'pipfile-spec': 6 },
        default: { requests: { hashes: ['sha256:0123'], index: 'pypi', version: `==${v}` } },
        develop: {},
      }),
  },
  {
    label: 'Cargo.lock',
    file: 'Cargo.lock',
    ecosystem: 'cargo',
    name: 'serde',
    from: '1.0.203',
    to: '1.0.210',
    write: (v) =>
      `# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "serde"\nversion = "${v}"\n` +
      `source = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "0123"\n`,
  },
  {
    label: 'composer.lock',
    file: 'composer.lock',
    ecosystem: 'composer',
    name: 'monolog/monolog',
    from: '3.6.0',
    to: '3.7.0',
    write: (v) => JSON.stringify({ packages: [{ name: 'monolog/monolog', version: v }], 'packages-dev': [] }),
  },
  {
    label: 'Gemfile.lock',
    file: 'Gemfile.lock',
    ecosystem: 'rubygems',
    name: 'rack',
    from: '3.0.8',
    to: '3.1.7',
    write: (v) =>
      `GEM\n  remote: https://rubygems.org/\n  specs:\n    rack (${v})\n\nPLATFORMS\n  ruby\n\n` +
      `DEPENDENCIES\n  rack\n\nBUNDLED WITH\n   2.5.11\n`,
  },
  {
    label: 'go.mod',
    file: 'go.mod',
    ecosystem: 'go',
    name: 'github.com/google/uuid',
    from: 'v1.5.0',
    to: 'v1.6.0',
    write: (v) => `module example.com/fixture\n\ngo 1.22\n\nrequire github.com/google/uuid ${v}\n`,
  },
  {
    label: 'pubspec.lock',
    file: 'pubspec.lock',
    ecosystem: 'pub',
    name: 'http',
    from: '1.2.1',
    to: '1.2.2',
    write: (v) =>
      `packages:\n  http:\n    dependency: "direct main"\n    description:\n      name: http\n` +
      `      sha256: "0123"\n      url: "https://pub.dev"\n    source: hosted\n    version: "${v}"\n` +
      `sdks:\n  dart: ">=3.3.0 <4.0.0"\n`,
  },
  {
    label: 'mix.lock (colon keys, as Mix writes them)',
    file: 'mix.lock',
    ecosystem: 'hex',
    name: 'plug',
    from: '1.15.3',
    to: '1.16.1',
    write: (v) => mixLock([mixEntry('plug', 'plug', v)]),
  },
  {
    label: 'mix.lock (arrow keys)',
    file: 'mix.lock',
    ecosystem: 'hex',
    name: 'plug',
    from: '1.15.3',
    to: '1.16.1',
    write: (v) => `%{"plug" => {:hex, :plug, "${v}", "0123abcd", [:mix], [], "hexpm", "4567cdef"}}\n`,
  },
  {
    label: 'packages.lock.json',
    file: 'packages.lock.json',
    ecosystem: 'nuget',
    name: 'Newtonsoft.Json',
    from: '13.0.1',
    to: '13.0.3',
    write: (v) =>
      JSON.stringify({
        version: 1,
        dependencies: {
          'net8.0': { 'Newtonsoft.Json': { type: 'Direct', requested: `[${v}, )`, resolved: v, contentHash: '0123' } },
        },
      }),
  },
  {
    label: 'gradle.lockfile',
    file: 'gradle.lockfile',
    ecosystem: 'maven',
    name: 'com.google.guava:guava',
    from: '33.0.0-jre',
    to: '33.2.1-jre',
    write: (v) =>
      `# This is a Gradle generated file for dependency locking.\n` +
      `com.google.guava:guava:${v}=compileClasspath,runtimeClasspath\nempty=annotationProcessor\n`,
  },
  {
    label: 'pom.xml',
    file: 'pom.xml',
    ecosystem: 'maven',
    name: 'com.google.guava:guava',
    from: '33.0.0-jre',
    to: '33.2.1-jre',
    write: (v) =>
      `<project>\n  <modelVersion>4.0.0</modelVersion>\n  <groupId>com.example</groupId>\n  <artifactId>fixture</artifactId>\n` +
      `  <version>1.0.0</version>\n  <dependencies>\n    <dependency>\n      <groupId>com.google.guava</groupId>\n` +
      `      <artifactId>guava</artifactId>\n      <version>${v}</version>\n    </dependency>\n  </dependencies>\n</project>\n`,
  },
];

describe.skipIf(!HAS_GIT)('version timeline for each lockfile', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'vg-timeline-lockfile-'));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it.each(LOCKFILES)('replays $label', async ({ file, ecosystem, name, from, to, write }) => {
    await commit(dir, file, write(from), `add ${name}`, '2024-01-01T00:00:00Z');
    await commit(dir, file, write(to), `bump ${name}`, '2024-02-01T00:00:00Z');

    const timelines = await buildVersionTimelines(dir);
    const eco = timelines?.ecosystems.find((e) => e.ecosystem === ecosystem);
    expect(eco?.lockfile).toBe(file);
    const pkg = eco?.packages.find((p) => p.name === name);
    expect(pkg?.changes.map((c) => [c.version, c.commit.subject])).toEqual([
      [from, `add ${name}`],
      [to, `bump ${name}`],
    ]);
  });
});

describe('parseMixLock', () => {
  it.each([
    {
      label: 'the colon keys Mix writes, not the dependency tuples inside an entry',
      lock: mixLock([
        mixEntry('mime', 'mime', '2.0.6'),
        '  "plug": {:hex, :plug, "1.16.1", "0123abcd", [:mix], [{:mime, "~> 1.0 or ~> 2.0", [hex: :mime, repo: "hexpm", optional: false]}], "hexpm", "4567cdef"},',
      ]),
      expected: { mime: '2.0.6', plug: '1.16.1' },
    },
    {
      label: 'the older arrow keys',
      lock: '%{"plug" => {:hex, :plug, "1.16.1", "0123abcd", [:mix], [], "hexpm", "4567cdef"}}\n',
      expected: { plug: '1.16.1' },
    },
    {
      // A 3-tuple (phoenix v1.0.0's lock) and a 7-tuple with no outer checksum (phoenix v1.3.0's).
      label: 'the shorter tuples older Mix versions wrote',
      lock: mixLock([
        '  "cowboy": {:hex, :cowboy, "1.0.2"},',
        '  "cowlib": {:hex, :cowlib, "1.0.2", "9d769a1d", [:make], [], "hexpm"},',
      ]),
      expected: { cowboy: '1.0.2', cowlib: '1.0.2' },
    },
    {
      label: 'only :hex entries, not :git or another SCM',
      lock: mixLock([
        '  "elixir_sense": {:git, "https://github.com/elixir-lsp/elixir_sense.git", "a15a1f4b", [ref: "a15a1f4b"]},',
        '  "internal_lib": {:vendored, :internal_lib, "0.3.0"},',
        mixEntry('plug', 'plug', '1.16.1'),
      ]),
      expected: { plug: '1.16.1' },
    },
    {
      // plausible's lock: the app is `hpack`, the Hex package is `hpack_erl`.
      label: 'a renamed dependency under its lock key',
      lock: mixLock(['  "hpack": {:hex, :hpack_erl, "0.3.0", "2461899c", [:rebar3], [], "hexpm", "d6137d70"},']),
      expected: { hpack: '0.3.0' },
    },
    {
      label: 'a lock key that is not a plain word',
      lock: mixLock([mixEntry('my-lib', 'my_lib', '0.1.0')]),
      expected: { 'my-lib': '0.1.0' },
    },
    {
      label: 'CRLF, spaces inside the tuple, an entry split over lines and an organisation repo',
      lock: [
        '%{',
        '  "acme_auth": {:hex, :acme_auth, "0.4.0", "aaaa", [:mix], [], "hexpm:acme", "bbbb"},',
        '  "jason": { :hex , :jason , "1.4.4" , "cccc", [:mix], [], "hexpm", "dddd"},',
        '  "plug":',
        '    {:hex,',
        '     :plug,',
        '     "1.16.1", "eeee", [:mix], [], "hexpm", "ffff"},',
        '}',
        '',
      ].join('\r\n'),
      expected: { acme_auth: '0.4.0', jason: '1.4.4', plug: '1.16.1' },
    },
    { label: 'nothing from an empty lock', lock: '%{}\n', expected: {} },
  ])('reads $label', ({ lock, expected }) => {
    expect(Object.fromEntries(parseMixLock(lock))).toEqual(expected);
  });
});

function run(register: (p: Command) => void, argv: string[]): Promise<unknown> {
  const program = new Command();
  program.exitOverride();
  register(program);
  return program.parseAsync(argv, { from: 'user' });
}

async function capture(fn: () => Promise<unknown>): Promise<{ stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
  try {
    await fn();
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { stdout, stderr };
}

// The two-commit repro from #745, through the CLI.
describe.skipIf(!HAS_GIT)('mix.lock history in vg bisect and vg why', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'vg-mix-timeline-'));
    git(dir, ['init', '-b', 'main']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    await commit(dir, 'mix.lock', mixLock([mixEntry('plug', 'plug', '1.15.3')]), 'add plug 1.15.3', '2024-01-01T00:00:00Z');
    await commit(dir, 'mix.lock', mixLock([mixEntry('plug', 'plug', '1.16.1')]), 'bump plug to 1.16.1', '2024-02-01T00:00:00Z');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('vg bisect names the commit that crossed the version line', async () => {
    const { stdout } = await capture(() => run(registerBisect, ['bisect', 'plug', '1.16.0', '--json', '-C', dir]));
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ package: 'plug', ecosystem: 'hex', currentVersion: '1.16.1', satisfiedNow: true });
    expect(result.firstEntered).toMatchObject({ kind: 'entered', version: '1.16.1', previousVersion: '1.15.3' });
    expect(result.firstEntered.commit.subject).toBe('bump plug to 1.16.1');
  });

  it('vg why lists every version of a Hex package', async () => {
    const { stdout } = await capture(() => run(registerWhy, ['why', 'plug', '--json', '-C', dir]));
    const history = JSON.parse(stdout).history as Array<{ version: string; commit: { subject: string } }>;
    expect(history.map((h) => [h.version, h.commit.subject])).toEqual([
      ['1.15.3', 'add plug 1.15.3'],
      ['1.16.1', 'bump plug to 1.16.1'],
    ]);
  });

  it('vg why words a miss like vg bisect, not as an npm lockfile', async () => {
    const { stderr } = await capture(() => run(registerWhy, ['why', 'left_pad', '-C', dir]));
    expect(stderr).toContain('no git history found for this package (lockfile). It may not be a resolved');
    expect(stderr).not.toContain('npm');
  });

  it('rebuilds a cache written before mix.lock was read, at the same HEAD', async () => {
    // A build from before this fix cached the repo at this HEAD with no hex timeline.
    const cacheDir = path.join(dir, '.vibgrate');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(
      path.join(cacheDir, 'version-timeline.json'),
      JSON.stringify({ schema: 3, timelines: { head, ecosystems: [] } }),
    );
    const timelines = await buildVersionTimelines(dir, { cacheDir });
    expect(timelines?.ecosystems.map((e) => e.ecosystem)).toEqual(['hex']);
    const rewritten = JSON.parse(await fs.readFile(path.join(cacheDir, 'version-timeline.json'), 'utf8'));
    expect(rewritten.timelines.ecosystems.map((e: { ecosystem: string }) => e.ecosystem)).toEqual(['hex']);
  });
});
